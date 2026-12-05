/**
 * Sabah planı, akşam raporu ve saha bildirimi. Şartname v2 → Sabah planı ve akşam raporu;
 * Tatiller, izinler … → Saha günleri. Ajan ve mobil uygulama kullanır.
 *
 * Akşam raporu ön doldurulmuş gelir: süreler günün canlı hesabından okunur. Onay günü kapatır
 * (daily_plans.onaylandi); sonraki değişiklikler düzeltme talebiyle yapılır.
 */
import { randomUUID } from "node:crypto";
import { breakAllowance } from "../compute/break-allowance.js";
import { sql } from "drizzle-orm";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import {
  AgentDaySummaryResponse,
  CloseRequest,
  CloseResponse,
  DayParams,
  ErrorResponse,
  FieldDay,
  FieldDayRequest,
  FieldDaysResponse,
  PlanRequest,
  PlanResponse,
  ReportResponse,
  StartResponse,
  WorkItemParams,
  WorkItemUpdate,
  WorkResponse,
  type PlanResponse as Plan,
  type ReportResponse as Report,
} from "@gtts/api";
import { queryRows, type Db } from "../db/client.js";
import { requireDevice, type AgentAuthOptions } from "../auth/agent-auth.js";
import { CLASSIFY_MAP, taskQuery, toTask, type TaskRow } from "../agent/shared.js";
import { ms, type Interval } from "../compute/intervals.js";
import { computeEmployeeDay, loadEmployee, type EmployeeRow } from "../compute/recompute.js";
import { enqueueDays } from "../compute/queue.js";
import { addDays, businessDayOf, businessDayWindow, zonedToUtc } from "../compute/tz.js";
import type { TimeEntry } from "../compute/day.js";
import { HttpError } from "../http-error.js";
import { listOwnFieldDays, submitFieldDay } from "../field-days.js";
import { currentDay } from "./me.js";
import { loadWork, setWorkDone } from "../daily-work.js";

/** Bu saate kadar plan girilmemişse gün "plan yok" sayılır (çalışanın yerel saati). */
export const PLAN_DEADLINE_LOCAL = "11:00";

const errors = { 400: ErrorResponse, 401: ErrorResponse, 403: ErrorResponse, 404: ErrorResponse, 409: ErrorResponse, 503: ErrorResponse };
const security = [{ cihazSertifikasi: [], ajanToken: [] }];


interface PlanRow {
  id: string;
  plan_notu: string | null;
  yarin_notu: string | null;
  plan_zamani: Date | null;
  rapor_zamani: Date | null;
  onaylandi: boolean;
}

interface ItemRow {
  task_id: string;
  planli: boolean;
  durum: "TAMAMLANDI" | "DEVAM" | "BLOKE" | null;
  bloke_nedeni: string | null;
}

const rangeOf = (i: Interval) => ({ baslangic: i.baslangic.toISOString(), bitis: i.bitis.toISOString() });
const sec = (msValue: number) => Math.round(msValue / 1000);

async function planRow(db: Db, employeeId: string, tarih: string): Promise<PlanRow | undefined> {
  const [row] = await queryRows<PlanRow>(
    db,
    sql`SELECT id, plan_notu, yarin_notu, plan_zamani, rapor_zamani, onaylandi FROM daily_plans
        WHERE employee_id = ${employeeId} AND is_gunu = ${tarih}::date`,
  );
  return row;
}

async function planItems(db: Db, planId: string | undefined): Promise<ItemRow[]> {
  if (!planId) return [];
  return queryRows<ItemRow>(db, sql`SELECT task_id, planli, durum, bloke_nedeni FROM daily_plan_items WHERE plan_id = ${planId}`);
}

/** "bugun" takma adını çözer ve tarihin gelecekte olmadığını denetler (çalışanın iş gününe göre). */
export function resolveDate(emp: EmployeeRow, tarih: string, now: Date): string {
  const bugun = businessDayOf(now, emp.saatDilimi);
  if (tarih === "bugun") return bugun;
  if (tarih > bugun) throw new HttpError(400, "Gelecek bir gün için işlem yapılamaz");
  return tarih;
}

async function buildPlan(db: Db, emp: EmployeeRow, tarih: string, now: Date): Promise<Plan> {
  const plan = await planRow(db, emp.id, tarih);
  const items = await planItems(db, plan?.id);
  const window = businessDayWindow(tarih, emp.saatDilimi);

  // Önceki plan: "Yarın için not" ve yarım kalan (DEVAM/BLOKE) görevler oradan gelir.
  const [prev] = await queryRows<{ id: string; yarin_notu: string | null }>(
    db,
    sql`SELECT id, yarin_notu FROM daily_plans WHERE employee_id = ${emp.id} AND is_gunu < ${tarih}::date
        ORDER BY is_gunu DESC LIMIT 1`,
  );
  const leftover = new Set(
    (await planItems(db, prev?.id)).filter((i) => i.durum === "DEVAM" || i.durum === "BLOKE").map((i) => i.task_id),
  );
  // Daha önce hiçbir plana girmemiş, yöneticinin atadığı görevler "yeni atanan" sayılır.
  const planned = new Set(
    (
      await queryRows<{ task_id: string }>(
        db,
        sql`SELECT DISTINCT i.task_id FROM daily_plan_items i JOIN daily_plans p ON p.id = i.plan_id
            WHERE p.employee_id = ${emp.id} AND i.planli`,
      )
    ).map((r) => r.task_id),
  );
  const open = (await queryRows<TaskRow>(db, taskQuery(sql`t.atanan_id = ${emp.id} AND t.durum = 'ACIK'`))).map(toTask);
  const rank = (t: (typeof open)[number]) => (t.atandi && !planned.has(t.id) ? 0 : leftover.has(t.id) ? 1 : 2);
  // Bugünün planında gün içinde "yapıldı" işaretlenen işler de listede kalır (plan yeniden kaydedilince düşmesin).
  const todayIds = items.filter((i) => i.planli).map((i) => i.task_id);
  const doneToday = (
    await queryRows<TaskRow>(db, taskQuery(sql`t.atanan_id = ${emp.id} AND t.durum = 'TAMAMLANDI' AND t.id = ANY(${sql.param(todayIds)}::uuid[])`))
  ).map(toTask);
  const aday = [
    ...open
      .sort((a, b) => rank(a) - rank(b) || b.olusturma_zamani.localeCompare(a.olusturma_zamani))
      .map((t) => ({ ...t, dunden_kalan: leftover.has(t.id), bugun_tamamlandi: false })),
    ...doneToday.map((t) => ({ ...t, dunden_kalan: false, bugun_tamamlandi: true })),
  ];

  const toplantilar = await queryRows<{ baslangic: Date; bitis: Date | null }>(
    db,
    sql`SELECT baslangic, bitis FROM calendar_events
        WHERE employee_id = ${emp.id} AND baslangic < ${window.bitis.toISOString()}
          AND coalesce(bitis, baslangic) >= ${window.baslangic.toISOString()}
        ORDER BY baslangic`,
  );
  const [unclosed] = await queryRows<{ tarih: string | null }>(
    db,
    sql`SELECT max(s.is_gunu)::text AS tarih FROM daily_summaries s
        WHERE s.employee_id = ${emp.id} AND s.gelis IS NOT NULL
          AND s.is_gunu < ${tarih}::date AND s.is_gunu >= ${addDays(tarih, -7)}::date
          AND NOT EXISTS (SELECT 1 FROM daily_plans p WHERE p.employee_id = s.employee_id AND p.is_gunu = s.is_gunu AND p.onaylandi)`,
  );

  const entered = !!plan?.plan_zamani;
  return {
    tarih,
    plan: entered
      ? { gorevler: items.filter((i) => i.planli).map((i) => i.task_id), not_metni: plan!.plan_notu, plan_zamani: plan!.plan_zamani!.toISOString() }
      : null,
    aday_gorevler: aday,
    toplantilar: toplantilar.map((m) => ({ baslangic: m.baslangic.toISOString(), bitis: m.bitis?.toISOString() ?? null })),
    dunku_not: prev?.yarin_notu ?? null,
    plan_yok: !entered && now >= zonedToUtc(tarih, PLAN_DEADLINE_LOCAL, emp.saatDilimi),
    kapanmamis_rapor: unclosed?.tarih ?? null,
    gun_kapali: plan?.onaylandi ?? false,
  };
}

/** Görev başına süre: GÖREV ve göreve dağıtılmış SAHA aralıkları. */
function taskSeconds(entries: readonly TimeEntry[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const e of entries) {
    if (e.taskId && (e.kategori === "GOREV" || e.kategori === "SAHA")) out.set(e.taskId, (out.get(e.taskId) ?? 0) + ms(e));
  }
  return out;
}

async function buildReport(db: Db, emp: EmployeeRow, tarih: string, now: Date): Promise<Report> {
  const plan = await planRow(db, emp.id, tarih);
  const items = await planItems(db, plan?.id);
  const { result } = await computeEmployeeDay(db, emp, tarih, now);
  const perTask = taskSeconds(result.entries);
  const plannedIds = items.filter((i) => i.planli).map((i) => i.task_id);
  const ids = [...new Set([...plannedIds, ...perTask.keys()])];
  const titles = new Map(
    (await queryRows<{ id: string; baslik: string }>(db, sql`SELECT id, baslik FROM tasks WHERE id = ANY(${sql.param(ids)}::uuid[])`)).map(
      (t) => [t.id, t.baslik],
    ),
  );
  const pick = (k: TimeEntry["kategori"], withTask = false) =>
    result.entries.filter((e) => e.kategori === k && (withTask || !e.taskId));
  const total = (list: readonly Interval[]) => sec(list.reduce((s, i) => s + ms(i), 0));
  const meetings = result.entries.filter((e) => e.kategori === "TOPLANTI");
  const gorevsiz = pick("GOREVSIZ");
  const aciklanmamis = pick("ACIKLANMAMIS");

  return {
    tarih,
    gun_kapali: plan?.onaylandi ?? false,
    planli: items
      .filter((i) => i.planli)
      .map((i) => ({
        task_id: i.task_id,
        baslik: titles.get(i.task_id) ?? "",
        sure_sn: sec(perTask.get(i.task_id) ?? 0),
        durum: i.durum,
        bloke_nedeni: i.bloke_nedeni,
      })),
    plan_disi: [...perTask.entries()]
      .filter(([id]) => !plannedIds.includes(id))
      .map(([id, msValue]) => ({ task_id: id, baslik: titles.get(id) ?? "", sure_sn: sec(msValue) })),
    toplantilar: meetings.map((m) => ({ ...rangeOf(m), calendar_event_id: m.calendarEventId, sure_sn: sec(ms(m)) })),
    toplanti_sn: total(meetings),
    gorevsiz: gorevsiz.map(rangeOf),
    gorevsiz_sn: total(gorevsiz),
    aciklanmamis: aciklanmamis.map(rangeOf),
    aciklanmamis_sn: total(aciklanmamis),
    saha: pick("SAHA").map(rangeOf),
    yarin_notu: plan?.yarin_notu ?? null,
  };
}

function inWindow(r: { baslangic: string; bitis: string }, w: Interval): boolean {
  const b = new Date(r.baslangic);
  const e = new Date(r.bitis);
  return e > b && b >= w.baslangic && e <= w.bitis;
}

export const agentDayRoutes = (db: Db, auth: AgentAuthOptions | null): FastifyPluginAsyncZod =>
  async (app) => {
    app.addHook("preHandler", requireDevice(db, auth));

    const employee = async (employeeId: string) => (await loadEmployee(db, employeeId))!;

    app.get(
      "/agent/day/:tarih/summary",
      {
        schema: {
          tags: ["ajan"],
          summary: "Tepsi paneli (Bugünüm): o ana kadarki gün özeti, plan ve kapanış durumu",
          security,
          params: DayParams,
          response: { 200: AgentDaySummaryResponse, ...errors },
        },
      },
      async (req) => {
        const emp = await employee(req.authDevice!.employeeId);
        const now = new Date();
        const tarih = resolveDate(emp, req.params.tarih, now);
        const [{ ozet }, plan, hakDk] = await Promise.all([currentDay(db, emp, tarih, now), planRow(db, emp.id, tarih), breakAllowance(db, emp.id, tarih)]);
        return {
          ozet,
          plan_girildi: plan?.plan_zamani != null,
          gun_kapandi: plan?.onaylandi ?? false,
          mola_hakki_sn: hakDk === null ? null : hakDk * 60,
        };
      },
    );

    app.get(
      "/agent/day/:tarih/plan",
      { schema: { tags: ["ajan"], summary: "Sabah planı penceresinin içeriği", security, params: DayParams, response: { 200: PlanResponse, ...errors } } },
      async (req) => {
        const emp = await employee(req.authDevice!.employeeId);
        const now = new Date();
        return buildPlan(db, emp, resolveDate(emp, req.params.tarih, now), now);
      },
    );

    app.put(
      "/agent/day/:tarih/plan",
      {
        schema: {
          tags: ["ajan"],
          summary: "Sabah planını yazar (en az 1 iş, isteğe bağlı not); gün kapanana kadar değiştirilebilir",
          security,
          params: DayParams,
          body: PlanRequest,
          response: { 200: PlanResponse, ...errors },
        },
      },
      async (req) => {
        const emp = await employee(req.authDevice!.employeeId);
        const now = new Date();
        const tarih = resolveDate(emp, req.params.tarih, now);
        if (tarih !== businessDayOf(now, emp.saatDilimi)) throw new HttpError(400, "Plan yalnızca bugün için girilir");
        const gorevler = [...new Set(req.body.gorevler)];
        // Açık görevler ya da bugünün planında olup gün içinde yapıldı işaretlenenler.
        const own = await queryRows<{ id: string }>(
          db,
          sql`SELECT t.id FROM tasks t WHERE t.id = ANY(${sql.param(gorevler)}::uuid[]) AND t.atanan_id = ${emp.id}
                AND (t.durum = 'ACIK' OR EXISTS (
                  SELECT 1 FROM daily_plan_items i JOIN daily_plans p ON p.id = i.plan_id
                  WHERE i.task_id = t.id AND i.planli AND p.employee_id = ${emp.id} AND p.is_gunu = ${tarih}::date))`,
        );
        if (own.length !== gorevler.length) throw new HttpError(400, "Plan yalnızca size atanmış açık görevlerden oluşur");

        await db.transaction(async (tx) => {
          await tx.execute(sql`
            INSERT INTO daily_plans (id, employee_id, is_gunu) VALUES (${randomUUID()}, ${emp.id}, ${tarih}::date)
            ON CONFLICT (employee_id, is_gunu) DO NOTHING`);
          const plan = (
            await tx.execute(sql`SELECT id, onaylandi FROM daily_plans WHERE employee_id = ${emp.id} AND is_gunu = ${tarih}::date FOR UPDATE`)
          ).rows[0] as { id: string; onaylandi: boolean };
          if (plan.onaylandi) throw new HttpError(409, "Gün kapatıldı; plan değiştirilemez");
          await tx.execute(sql`
            UPDATE daily_plans SET plan_notu = ${req.body.not_metni ?? null}, plan_zamani = now() WHERE id = ${plan.id}`);
          // Plandan çıkarılanlar silinir; kalanların gün içindeki "yapıldı" işareti korunur.
          await tx.execute(sql`
            DELETE FROM daily_plan_items WHERE plan_id = ${plan.id} AND planli AND NOT (task_id = ANY(${sql.param(gorevler)}::uuid[]))`);
          for (const taskId of gorevler) {
            await tx.execute(sql`
              INSERT INTO daily_plan_items (plan_id, task_id, planli) VALUES (${plan.id}, ${taskId}, true)
              ON CONFLICT (plan_id, task_id) DO UPDATE SET planli = true`);
          }
        });
        return buildPlan(db, emp, tarih, now);
      },
    );

    app.get(
      "/agent/day/:tarih/work",
      {
        schema: {
          tags: ["ajan"],
          summary: "Günlük işlerim: bugünün planındaki işler ve yapıldı işaretleri",
          security,
          params: DayParams,
          response: { 200: WorkResponse, ...errors },
        },
      },
      async (req) => {
        const emp = await employee(req.authDevice!.employeeId);
        return loadWork(db, emp, resolveDate(emp, req.params.tarih, new Date()));
      },
    );

    app.put(
      "/agent/day/:tarih/work/:task_id",
      {
        schema: {
          tags: ["ajan"],
          summary: "İşi yapıldı işaretler ya da işareti kaldırır (yalnızca bugün, gün kapanmadan)",
          description: "İşaret plan kalemine ve göreve yazılır: akşam raporunda \"Tamamlandı\" hazır gelir, görev tamamlanmış sayılır.",
          security,
          params: WorkItemParams,
          body: WorkItemUpdate,
          response: { 200: WorkResponse, ...errors },
        },
      },
      async (req) => {
        const emp = await employee(req.authDevice!.employeeId);
        const now = new Date();
        const tarih = resolveDate(emp, req.params.tarih, now);
        await setWorkDone(db, emp, tarih, req.params.task_id, req.body.tamamlandi, now);
        return loadWork(db, emp, tarih);
      },
    );

    app.get(
      "/agent/day/:tarih/report",
      {
        schema: {
          tags: ["ajan"],
          summary: "Akşam raporu için ön doldurulmuş veri (görev süreleri, toplantılar, görevsiz ve açıklanmamış süre)",
          security,
          params: DayParams,
          response: { 200: ReportResponse, ...errors },
        },
      },
      async (req) => {
        const emp = await employee(req.authDevice!.employeeId);
        const now = new Date();
        return buildReport(db, emp, resolveDate(emp, req.params.tarih, now), now);
      },
    );

    app.post(
      "/agent/day/:tarih/close",
      {
        schema: {
          tags: ["ajan"],
          summary: "Akşam raporunu onaylar: görev durumları, dağıtımlar, sınıflandırmalar; günü kapatır",
          description: "Onaydan sonra değişiklikler düzeltme talebiyle yapılır (409).",
          security,
          params: DayParams,
          body: CloseRequest,
          response: { 200: CloseResponse, ...errors },
        },
      },
      async (req) => {
        const device = req.authDevice!;
        const emp = await employee(device.employeeId);
        const now = new Date();
        const tarih = resolveDate(emp, req.params.tarih, now);
        const body = req.body;
        const window = businessDayWindow(tarih, emp.saatDilimi);

        const plan = await planRow(db, emp.id, tarih);
        if (plan?.onaylandi) throw new HttpError(409, "Gün zaten kapatıldı; değişiklik için düzeltme talebi açın");
        const planned = (await planItems(db, plan?.id)).filter((i) => i.planli).map((i) => i.task_id);
        const stated = body.durumlar.map((d) => d.task_id);
        if (new Set(stated).size !== stated.length || stated.length !== planned.length || !planned.every((p) => stated.includes(p))) {
          throw new HttpError(400, "Her planlı görev için bir durum seçilmeli (ve yalnızca planlı görevler için)");
        }
        if (body.durumlar.some((d) => d.durum === "BLOKE" && !d.bloke_nedeni)) throw new HttpError(400, "Bloke görev için kısa bir neden yazılmalı");
        if (![...body.dagitimlar, ...body.siniflandirmalar].every((r) => inWindow(r, window))) {
          throw new HttpError(400, "Dağıtım ve sınıflandırma aralıkları günün içinde olmalı");
        }
        const allocTasks = [...new Set(body.dagitimlar.map((d) => d.task_id))];
        const ownTasks = await queryRows<{ id: string }>(
          db,
          sql`SELECT id FROM tasks WHERE id = ANY(${sql.param(allocTasks)}::uuid[]) AND atanan_id = ${emp.id}`,
        );
        if (ownTasks.length !== allocTasks.length) throw new HttpError(400, "Süre yalnızca size atanmış görevlere dağıtılabilir");

        // Plan dışı çalışılan görevler raporda listelenir (başlıklar ekip arkadaşlarına da görünür).
        const { result } = await computeEmployeeDay(db, emp, tarih, now);
        const unplanned = [...new Set([...taskSeconds(result.entries).keys(), ...allocTasks])].filter((t) => !planned.includes(t));

        const raporZamani = await db.transaction(async (tx) => {
          await tx.execute(sql`
            INSERT INTO daily_plans (id, employee_id, is_gunu) VALUES (${randomUUID()}, ${emp.id}, ${tarih}::date)
            ON CONFLICT (employee_id, is_gunu) DO NOTHING`);
          const row = (
            await tx.execute(sql`SELECT id, onaylandi FROM daily_plans WHERE employee_id = ${emp.id} AND is_gunu = ${tarih}::date FOR UPDATE`)
          ).rows[0] as { id: string; onaylandi: boolean };
          if (row.onaylandi) throw new HttpError(409, "Gün zaten kapatıldı; değişiklik için düzeltme talebi açın");

          for (const d of body.durumlar) {
            await tx.execute(sql`
              UPDATE daily_plan_items SET durum = ${d.durum}, bloke_nedeni = ${d.durum === "BLOKE" ? d.bloke_nedeni! : null}
              WHERE plan_id = ${row.id} AND task_id = ${d.task_id}`);
          }
          for (const taskId of unplanned) {
            await tx.execute(sql`
              INSERT INTO daily_plan_items (plan_id, task_id, planli) VALUES (${row.id}, ${taskId}, false)
              ON CONFLICT (plan_id, task_id) DO NOTHING`);
          }
          const done = body.durumlar.filter((d) => d.durum === "TAMAMLANDI").map((d) => d.task_id);
          if (done.length > 0) {
            await tx.execute(sql`
              UPDATE tasks SET durum = 'TAMAMLANDI' WHERE id = ANY(${sql.param(done)}::uuid[]) AND atanan_id = ${emp.id}`);
          }
          // Gün içinde yapıldı işaretlenip raporda "devam" ya da "bloke" seçilen iş yeniden açılır.
          const notDone = body.durumlar.filter((d) => d.durum !== "TAMAMLANDI").map((d) => d.task_id);
          if (notDone.length > 0) {
            await tx.execute(sql`
              UPDATE tasks SET durum = 'ACIK'
              WHERE id = ANY(${sql.param(notDone)}::uuid[]) AND atanan_id = ${emp.id} AND durum = 'TAMAMLANDI'`);
          }
          for (const a of body.dagitimlar) {
            await tx.execute(sql`
              INSERT INTO allocations (employee_id, is_gunu, aralik, task_id, kaynak)
              VALUES (${emp.id}, ${tarih}::date, tstzrange(${a.baslangic}, ${a.bitis}), ${a.task_id}, 'AKSAM_RAPORU')`);
          }
          for (const c of body.siniflandirmalar) {
            const { kategori, altTur } = CLASSIFY_MAP[c.secim];
            await tx.execute(sql`
              INSERT INTO classifications (employee_id, device_id, aralik, kategori, alt_tur, not_metni, kaynak)
              VALUES (${emp.id}, ${device.id}, tstzrange(${c.baslangic}, ${c.bitis}), ${kategori}, ${altTur},
                      ${c.not_metni ?? null}, 'AKSAM_RAPORU')`);
          }
          const updated = (
            await tx.execute(sql`
              UPDATE daily_plans SET onaylandi = true, rapor_zamani = now(), yarin_notu = ${body.yarin_notu ?? null}
              WHERE id = ${row.id} RETURNING rapor_zamani`)
          ).rows[0] as { rapor_zamani: string };
          // Kişisel cihazda "Günü kapat": bugün bu andan sonra olay toplanmaz.
          if (device.sahiplik === "KISISEL" && tarih === businessDayOf(now, emp.saatDilimi)) {
            await tx.execute(sql`
              INSERT INTO collection_overrides (employee_id, is_gunu, tur, device_id) VALUES (${emp.id}, ${tarih}::date, 'KAPAT', ${device.id})`);
          }
          await enqueueDays(tx, emp.id, [window.baslangic]);
          return new Date(updated.rapor_zamani);
        });
        return { tarih, rapor_zamani: raporZamani.toISOString() };
      },
    );

    app.post(
      "/agent/day/:tarih/start",
      {
        schema: {
          tags: ["ajan"],
          summary: "Güne başla: kişisel cihazda olay toplama bu andan gün sonuna açılır",
          description: "Mesai dışında ya da \"Günü kapat\"tan sonra çalışan kişisel cihaz için. Şirket cihazında etkisi yoktur.",
          security,
          params: DayParams,
          response: { 200: StartResponse, ...errors },
        },
      },
      async (req) => {
        const device = req.authDevice!;
        const emp = await employee(device.employeeId);
        const now = new Date();
        const tarih = resolveDate(emp, req.params.tarih, now);
        if (tarih !== businessDayOf(now, emp.saatDilimi)) throw new HttpError(400, "Güne yalnızca bugün başlanabilir");
        const [row] = await queryRows<{ zaman: Date }>(
          db,
          sql`INSERT INTO collection_overrides (employee_id, is_gunu, tur, device_id)
              VALUES (${emp.id}, ${tarih}::date, 'BASLAT', ${device.id}) RETURNING zaman`,
        );
        return { tarih, zaman: row!.zaman.toISOString() };
      },
    );

    // ───────────── Saha bildirimi ─────────────

    app.get(
      "/agent/field-days",
      {
        schema: {
          tags: ["ajan"],
          summary: "Saha bildirimlerim (son 30 gün ve ilerisi)",
          security,
          response: { 200: FieldDaysResponse, ...errors },
        },
      },
      async (req) => ({ saha_gunleri: await listOwnFieldDays(db, req.authDevice!.employeeId) }),
    );

    app.post(
      "/agent/field-days",
      {
        schema: {
          tags: ["ajan"],
          summary: "Saha bildirimi açar (onay yöneticide) ya da gerçekleşen saatleri girer",
          description: "Başlangıcı geçmiş (bildirimsiz) saha günü gerekçeyle açılabilir. Konum bilgisi istenmez.",
          security,
          body: FieldDayRequest,
          response: { 200: FieldDay, 201: FieldDay, ...errors },
        },
      },
      async (req, reply) => {
        const { created, field } = await submitFieldDay(db, req.authDevice!.employeeId, req.body);
        return reply.code(created ? 201 : 200).send(field);
      },
    );
  };
