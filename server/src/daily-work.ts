/**
 * Günlük işlerim: bugünün sabah planındaki işler madde madde; kişi yaptığını gün içinde işaretler
 * (masaüstü ana penceresi ve panelde Bugünüm). İşaret plan kalemine (akşam raporunda "Tamamlandı" hazır
 * gelir) ve göreve (yöneticinin Görevler ekranında tamamlandı görünür) birlikte yazılır; gün kapanana
 * kadar geri alınabilir. Ajan (/agent/day/…/work) ve panel (/me/day/…/work) aynı kuralları kullanır.
 *
 * Zamanlayıcı (PUT /agent/timer) iş günü sınırını geçmez: bugünün çalışan görevi yalnızca bugünün
 * zamanlayıcı olaylarından okunur. Çalıştığı iş yapıldı işaretlenince, iptal edilince ya da gün
 * kapatılınca sunucu o anda bir durdurma olayı yazar.
 *
 * Çalışan kendi açtığı görevi hızlı ekleyebilir (bugünün planının sonuna), yeniden adlandırabilir ve iptal
 * edebilir; yöneticinin atadığı göreve dokunamaz.
 */
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import type { AgentTask, WorkResponse } from "@gtts/api";
import { queryRows, type Db } from "./db/client.js";
import type { EmployeeRow } from "./compute/recompute.js";
import { enqueueDays } from "./compute/queue.js";
import { businessDayOf, businessDayWindow } from "./compute/tz.js";
import { HttpError } from "./http-error.js";
import { audit } from "./audit.js";
import { taskQuery, toTask, type TaskRow } from "./agent/shared.js";
import { deliverBounty, withdrawDelivery } from "./bounty-delivery.js";
import { defaultLinkedProject } from "./task-sync.js";

type Executor = Pick<Db, "execute">;
/** What the timer needs to know about a person: who, and where their business day starts. */
export type TimerPerson = Pick<EmployeeRow, "id" | "saatDilimi">;

/** Cihaz saatinin ileride olabileceği pay (zamanlayıcı olayları için; agent-inputs ile aynı). */
const FUTURE_TOLERANCE_MS = 5 * 60 * 1000;

/** "bugun" takma adını çözer; gelecek gün sorulamaz (çalışanın iş gününe göre). */
export function workDate(emp: EmployeeRow, tarih: string, now: Date): string {
  const bugun = businessDayOf(now, emp.saatDilimi);
  if (tarih === "bugun") return bugun;
  if (tarih > bugun) throw new HttpError(400, "Gelecek bir gün için işlem yapılamaz");
  return tarih;
}

interface WorkRow {
  task_id: string;
  baslik: string;
  olusturan_id: string;
  atanan_id: string;
  ad_soyad: string | null;
  tamamlandi: boolean;
  tamamlanma_zamani: Date | null;
  acik_gorev: boolean;
  teslim: WorkResponse["isler"][number]["teslim"];
}

/**
 * Zamanlayıcının bugün çalıştığı görev: bugünün (iş günü 05:00'ten) son zamanlayıcı olayı bir göreve
 * başlatmaysa o görev, durdurmaysa ya da bugün olay yoksa null.
 */
export async function runningTask(db: Executor, emp: TimerPerson, now: Date): Promise<string | null> {
  const window = businessDayWindow(businessDayOf(now, emp.saatDilimi), emp.saatDilimi);
  const { rows } = await db.execute<{ task_id: string | null }>(sql`
    SELECT task_id FROM timer_events
    WHERE employee_id = ${emp.id} AND cihaz_zamani >= ${window.baslangic.toISOString()}
      AND cihaz_zamani <= ${new Date(now.getTime() + FUTURE_TOLERANCE_MS).toISOString()}
    ORDER BY cihaz_zamani DESC, id DESC LIMIT 1`);
  return rows[0]?.task_id ?? null;
}

/**
 * Zamanlayıcı çalışıyorsa (taskId verilirse yalnızca o görevde) şu anda durdurur: durdurma olayı yazılır,
 * gün yeniden hesaplanmak üzere kuyruğa girer. Durdurduysa true.
 */
export async function stopTimer(tx: Executor, emp: TimerPerson, now: Date, deviceId: string | null, taskId?: string): Promise<boolean> {
  const calisan = await runningTask(tx, emp, now);
  if (!calisan || (taskId !== undefined && calisan !== taskId)) return false;
  await tx.execute(sql`
    INSERT INTO timer_events (employee_id, device_id, event_uuid, task_id, cihaz_zamani)
    VALUES (${emp.id}, ${deviceId}, ${randomUUID()}, NULL, ${now.toISOString()})`);
  await enqueueDays(tx, emp.id, [now]);
  return true;
}

/** Planın işleri: yöneticinin atadıkları önce, sonra açılış sırasıyla (sabah girilen sırayla, hızlı eklenen sonda). */
export async function loadWork(db: Db, emp: EmployeeRow, tarih: string, now = new Date()): Promise<WorkResponse> {
  const [plan] = await queryRows<{ id: string; plan_zamani: Date | null; onaylandi: boolean }>(
    db,
    sql`SELECT id, plan_zamani, onaylandi FROM daily_plans WHERE employee_id = ${emp.id} AND is_gunu = ${tarih}::date`,
  );
  const rows = plan
    ? await queryRows<WorkRow>(
        db,
        sql`SELECT t.id AS task_id, t.baslik, t.olusturan_id, t.atanan_id, e.ad_soyad,
                   (i.durum IS NOT DISTINCT FROM 'TAMAMLANDI' OR t.durum = 'TAMAMLANDI') AS tamamlandi, t.tamamlanma_zamani,
                   b.id IS NOT NULL AS acik_gorev,
                   (SELECT x.durum FROM work_declarations x WHERE x.task_id = t.id AND x.teslim
                    ORDER BY x.guncelleme DESC, x.id LIMIT 1) AS teslim
            FROM daily_plan_items i JOIN tasks t ON t.id = i.task_id LEFT JOIN employees e ON e.id = t.olusturan_id
            LEFT JOIN bounties b ON b.task_id = t.id
            WHERE i.plan_id = ${plan.id} AND i.planli
            ORDER BY (t.olusturan_id <> t.atanan_id) DESC, t.olusturma_zamani, t.id`,
      )
    : [];
  const bugun = tarih === businessDayOf(now, emp.saatDilimi);
  return {
    tarih,
    plan_girildi: !!plan?.plan_zamani,
    gun_kapali: plan?.onaylandi ?? false,
    calisan_gorev_id: bugun ? await runningTask(db, emp, now) : null,
    isler: rows.map((r) => {
      const atandi = r.olusturan_id !== r.atanan_id;
      return {
        task_id: r.task_id,
        baslik: r.baslik,
        atandi,
        kendi: !atandi,
        atayan: atandi ? { employee_id: r.olusturan_id, ad_soyad: r.ad_soyad } : null,
        tamamlandi: r.tamamlandi,
        tamamlanma_zamani: r.tamamlandi ? (r.tamamlanma_zamani?.toISOString() ?? null) : null,
        acik_gorev: r.acik_gorev,
        teslim: r.acik_gorev ? r.teslim : null,
      };
    }),
  };
}

/**
 * İşi yapıldı işaretler ya da işareti kaldırır (yalnızca bugünün planındaki işler, gün kapanmadan).
 * Zamanlayıcı bu işte çalışıyorsa yapıldı işaretiyle durur. Açık Görev kartında işaret işi teslim eder (onay
 * bekleyen teslimi kaldırmak geri çeker); kartı ilanı yayımlayanın onayı tamamlar (src/bounty-delivery.ts).
 */
export async function setWorkDone(
  db: Db,
  emp: EmployeeRow,
  tarih: string,
  taskId: string,
  done: boolean,
  now: Date,
  deviceId: string | null = null,
): Promise<void> {
  if (tarih !== businessDayOf(now, emp.saatDilimi)) throw new HttpError(400, "Yalnızca bugünün işleri işaretlenir");
  await db.transaction(async (tx) => {
    const plan = (
      await tx.execute(sql`SELECT id, onaylandi FROM daily_plans WHERE employee_id = ${emp.id} AND is_gunu = ${tarih}::date FOR UPDATE`)
    ).rows[0] as { id: string; onaylandi: boolean } | undefined;
    if (!plan) throw new HttpError(404, "Bugün için plan girilmedi");
    if (plan.onaylandi) throw new HttpError(409, "Gün kapatıldı; işaretler değiştirilemez");
    const item = await tx.execute(sql`
      UPDATE daily_plan_items SET durum = ${done ? "TAMAMLANDI" : null}, bloke_nedeni = NULL
      WHERE plan_id = ${plan.id} AND task_id = ${taskId} AND planli`);
    if (!item.rowCount) throw new HttpError(404, "Bu iş bugünkü planında yok");
    const acikGorev = done ? await deliverBounty(tx, emp, taskId, { kati: true, now }) : await withdrawDelivery(tx, emp, taskId);
    if (!acikGorev) {
      // tamamlanma_zamani tetikleyiciyle (0027).
      const durum = done ? "TAMAMLANDI" : "ACIK";
      await tx.execute(sql`
        UPDATE tasks SET durum = ${durum} WHERE id = ${taskId} AND atanan_id = ${emp.id} AND durum <> ${durum} AND durum <> 'IPTAL'`);
    }
    if (done) await stopTimer(tx, emp, now, deviceId, taskId);
  });
}

/** Bugünün plan satırını (yoksa açıp) kilitler ve kimliğini verir; gün kapatıldıysa 409. */
async function todaysPlan(tx: Executor, emp: EmployeeRow, tarih: string): Promise<string> {
  await tx.execute(sql`
    INSERT INTO daily_plans (id, employee_id, is_gunu) VALUES (${randomUUID()}, ${emp.id}, ${tarih}::date)
    ON CONFLICT (employee_id, is_gunu) DO NOTHING`);
  const plan = (
    await tx.execute(sql`SELECT id, onaylandi FROM daily_plans WHERE employee_id = ${emp.id} AND is_gunu = ${tarih}::date FOR UPDATE`)
  ).rows[0] as { id: string; onaylandi: boolean };
  if (plan.onaylandi) throw new HttpError(409, "Gün kapatıldı; iş eklenemez");
  return plan.id;
}

/**
 * Hızlı ekleme: çalışan kendine görev açar ve bugünün planının sonuna ekler. Plan satırı yoksa açılır;
 * plan henüz girilmediyse bu iş planı başlatır (plan_zamani). Gün kapatıldıysa 409.
 */
export async function addWork(db: Db, emp: EmployeeRow, tarih: string, baslik: string, now: Date): Promise<void> {
  if (tarih !== businessDayOf(now, emp.saatDilimi)) throw new HttpError(400, "İş yalnızca bugünün listesine eklenir");
  await db.transaction(async (tx) => {
    const plan = await todaysPlan(tx, emp, tarih);
    const taskId = randomUUID();
    // In the verimx7 project the person last planned a synced task of, if any (the task then goes to verimx7 too).
    const proje = await defaultLinkedProject(tx, emp.id);
    await tx.execute(sql`
      INSERT INTO tasks (id, atanan_id, olusturan_id, baslik, proje_id, olusturma_zamani)
      VALUES (${taskId}, ${emp.id}, ${emp.id}, ${baslik}, ${proje}, ${now.toISOString()})`);
    await tx.execute(sql`INSERT INTO daily_plan_items (plan_id, task_id, planli) VALUES (${plan}, ${taskId}, true)`);
    await tx.execute(sql`UPDATE daily_plans SET plan_zamani = coalesce(plan_zamani, now()) WHERE id = ${plan}`);
  });
}

/**
 * Açık bir görevi bugüne alır: kişiye atanmış, henüz tamamlanmamış görev bugünün planına eklenir (ana ekrandaki
 * "Açık işlerim"). Zaten plandaysa bir şey değişmez; plan girilmediyse bu iş planı başlatır. Gün kapatıldıysa 409.
 */
export async function planOpenTask(db: Db, emp: EmployeeRow, tarih: string, taskId: string, now: Date): Promise<void> {
  if (tarih !== businessDayOf(now, emp.saatDilimi)) throw new HttpError(400, "İş yalnızca bugünün listesine eklenir");
  await db.transaction(async (tx) => {
    const t = (await tx.execute(sql`SELECT durum FROM tasks WHERE id = ${taskId} AND atanan_id = ${emp.id} FOR UPDATE`)).rows[0] as { durum: string } | undefined;
    if (!t || t.durum === "IPTAL") throw new HttpError(404, "Görev bulunamadı");
    if (t.durum !== "ACIK") throw new HttpError(409, "Bu görev zaten tamamlandı");
    const plan = await todaysPlan(tx, emp, tarih);
    await tx.execute(sql`
      INSERT INTO daily_plan_items (plan_id, task_id, planli) VALUES (${plan}, ${taskId}, true)
      ON CONFLICT (plan_id, task_id) DO UPDATE SET planli = true`);
    await tx.execute(sql`UPDATE daily_plans SET plan_zamani = coalesce(plan_zamani, now()) WHERE id = ${plan}`);
  });
}

/**
 * Çalışanın kendi açtığı görevi yeniden adlandırır ya da iptal eder (yöneticinin atadığı görevde 403).
 * İptal: görev IPTAL olur, bugünün kapanmamış planından (yapıldı işaretlenmediyse) çıkar, zamanlayıcı bu
 * görevde çalışıyorsa durur. Değişiklik denetim kaydına yazılır.
 */
export async function updateOwnTask(
  db: Db,
  emp: EmployeeRow,
  taskId: string,
  body: { baslik?: string; iptal?: true },
  now: Date,
  deviceId: string | null = null,
): Promise<AgentTask> {
  await db.transaction(async (tx) => {
    const t = (
      await tx.execute(sql`SELECT olusturan_id, atanan_id, baslik, durum FROM tasks WHERE id = ${taskId} AND atanan_id = ${emp.id} FOR UPDATE`)
    ).rows[0] as { olusturan_id: string; atanan_id: string; baslik: string; durum: string } | undefined;
    if (!t || t.durum === "IPTAL") throw new HttpError(404, "Görev bulunamadı");
    if (t.olusturan_id !== t.atanan_id) throw new HttpError(403, "Yöneticinin atadığı görev değiştirilemez");
    if (body.iptal && t.durum === "TAMAMLANDI") throw new HttpError(409, "Tamamlanmış görev iptal edilemez");
    const sets = [];
    if (body.baslik !== undefined && body.baslik !== t.baslik) sets.push(sql`baslik = ${body.baslik}`);
    if (body.iptal) sets.push(sql`durum = 'IPTAL'`);
    if (sets.length === 0) return;
    await tx.execute(sql`UPDATE tasks SET ${sql.join(sets, sql`, `)} WHERE id = ${taskId}`);
    if (body.iptal) {
      const bugun = businessDayOf(now, emp.saatDilimi);
      await tx.execute(sql`
        DELETE FROM daily_plan_items i USING daily_plans p
        WHERE i.plan_id = p.id AND p.employee_id = ${emp.id} AND p.is_gunu = ${bugun}::date AND NOT p.onaylandi
          AND i.task_id = ${taskId} AND i.durum IS DISTINCT FROM 'TAMAMLANDI'`);
      await stopTimer(tx, emp, now, deviceId, taskId);
    }
    await audit(tx, emp.id, body.iptal ? "GOREV_IPTAL" : "GOREV_DUZENLE", `task:${taskId}`, {
      onceki: { baslik: t.baslik, durum: t.durum },
      yeni: { ...(body.baslik !== undefined ? { baslik: body.baslik } : {}), ...(body.iptal ? { durum: "IPTAL" } : {}) },
    });
  });
  const [row] = await queryRows<TaskRow>(db, taskQuery(sql`t.id = ${taskId}`));
  return toTask(row!);
}
