/**
 * Günlük işlerim: bugünün sabah planındaki işler madde madde; kişi yaptığını gün içinde işaretler
 * (masaüstü ana penceresi ve panelde Bugünüm). İşaret plan kalemine (akşam raporunda "Tamamlandı" hazır
 * gelir) ve göreve (yöneticinin Görevler ekranında tamamlandı görünür) birlikte yazılır; gün kapanana
 * kadar geri alınabilir. Ajan (/agent/day/…/work) ve panel (/me/day/…/work) aynı kuralları kullanır.
 */
import { sql } from "drizzle-orm";
import type { WorkResponse } from "@gtts/api";
import { queryRows, type Db } from "./db/client.js";
import type { EmployeeRow } from "./compute/recompute.js";
import { businessDayOf } from "./compute/tz.js";
import { HttpError } from "./http-error.js";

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
}

/** Planın işleri: yöneticinin atadıkları önce, sonra açılış sırasıyla (sabah girilen sırayla). */
export async function loadWork(db: Db, emp: EmployeeRow, tarih: string): Promise<WorkResponse> {
  const [plan] = await queryRows<{ id: string; plan_zamani: Date | null; onaylandi: boolean }>(
    db,
    sql`SELECT id, plan_zamani, onaylandi FROM daily_plans WHERE employee_id = ${emp.id} AND is_gunu = ${tarih}::date`,
  );
  const rows = plan
    ? await queryRows<WorkRow>(
        db,
        sql`SELECT t.id AS task_id, t.baslik, t.olusturan_id, t.atanan_id, e.ad_soyad,
                   (i.durum IS NOT DISTINCT FROM 'TAMAMLANDI' OR t.durum = 'TAMAMLANDI') AS tamamlandi, t.tamamlanma_zamani
            FROM daily_plan_items i JOIN tasks t ON t.id = i.task_id LEFT JOIN employees e ON e.id = t.olusturan_id
            WHERE i.plan_id = ${plan.id} AND i.planli
            ORDER BY (t.olusturan_id <> t.atanan_id) DESC, t.olusturma_zamani, t.id`,
      )
    : [];
  return {
    tarih,
    plan_girildi: !!plan?.plan_zamani,
    gun_kapali: plan?.onaylandi ?? false,
    isler: rows.map((r) => {
      const atandi = r.olusturan_id !== r.atanan_id;
      return {
        task_id: r.task_id,
        baslik: r.baslik,
        atandi,
        atayan: atandi ? { employee_id: r.olusturan_id, ad_soyad: r.ad_soyad } : null,
        tamamlandi: r.tamamlandi,
        tamamlanma_zamani: r.tamamlandi ? (r.tamamlanma_zamani?.toISOString() ?? null) : null,
      };
    }),
  };
}

/** İşi yapıldı işaretler ya da işareti kaldırır (yalnızca bugünün planındaki işler, gün kapanmadan). */
export async function setWorkDone(db: Db, emp: EmployeeRow, tarih: string, taskId: string, done: boolean, now: Date): Promise<void> {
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
    // tamamlanma_zamani tetikleyiciyle (0027).
    const durum = done ? "TAMAMLANDI" : "ACIK";
    await tx.execute(sql`UPDATE tasks SET durum = ${durum} WHERE id = ${taskId} AND atanan_id = ${emp.id} AND durum <> ${durum}`);
  });
}
