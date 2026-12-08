/**
 * Çalışanların bir günü için istisnalar (veritabanından girdileri toplar, kuralları
 * compute/exceptions.ts uygular). İstisna ekranı ve bildirim işi aynı hesabı kullanır.
 */
import { sql } from "drizzle-orm";
import { queryRows, type Db } from "../db/client.js";
import { computeEmployeeDay, loadDayCalendars, loadEmployee, type EmployeeRow } from "./recompute.js";
import { subtract } from "./intervals.js";
import { businessDayWindow, zonedToUtc } from "./tz.js";
import { dayExceptions, WEEKLY_LIMIT_SN, type DayException } from "./exceptions.js";
import { PLAN_DEADLINE_LOCAL } from "../day-plan.js";
import { breakAllowances } from "./break-allowance.js";
import { mapLimit } from "../map-limit.js";

/** Aynı anda hesaplanan kişi-gün sayısı (her biri ~6 sorgu; havuz 10 bağlantı). */
const COMPUTE_CONCURRENCY = 4;

/** Gün, kapanmamışsa `now` anına kadar hesaplanır. Çalışan yoksa null. */
export async function employeeDayExceptions(db: Db, employeeId: string, tarih: string, now: Date): Promise<DayException[] | null> {
  const emp = await loadEmployee(db, employeeId);
  if (!emp) return null;
  return (await employeesDayExceptions(db, [emp], tarih, now)).get(emp.id)!;
}

/**
 * Birden çok kişinin aynı günü: takvim, plan, ajan olayı sayıları, yıllık fazla çalışma ve mola hakkı kişi
 * sayısından bağımsız birkaç sorguyla okunur; günün kendisi kişi başına hesaplanır (aynı anda en fazla dört).
 * Her kişi en fazla bir kez verilir; sonuç kişi kimliğine göredir.
 */
export async function employeesDayExceptions(
  db: Db,
  emps: readonly EmployeeRow[],
  tarih: string,
  now: Date,
): Promise<Map<string, DayException[]>> {
  // Serbest uzmana istisna üretilmez (mesaisi, planı, molası yoktur); sonuçta boş listeyle yer alır.
  const serbest = emps.filter((e) => e.serbest);
  if (serbest.length) {
    const sonuc = await employeesDayExceptions(db, emps.filter((e) => !e.serbest), tarih, now);
    for (const e of serbest) sonuc.set(e.id, []);
    return sonuc;
  }
  if (emps.length === 0) return new Map();
  const reqs = emps.map((emp) => ({ emp, isGunu: tarih, window: businessDayWindow(tarih, emp.saatDilimi) }));
  const ids = sql.param(emps.map((e) => e.id));
  const tr = emps.filter((e) => e.ulke === "TR").map((e) => e.id);
  const [takvimler, planlar, olaylar, yillik, molalar] = await Promise.all([
    loadDayCalendars(db, reqs),
    queryRows<{ employee_id: string; girildi: boolean }>(
      db,
      sql`SELECT employee_id, plan_zamani IS NOT NULL AS girildi FROM daily_plans
          WHERE employee_id = ANY(${ids}::uuid[]) AND is_gunu = ${tarih}::date`,
    ),
    queryRows<{ employee_id: string; farkli_ag: number; durdurma: number }>(
      db,
      sql`SELECT w.id AS employee_id,
                 count(a.*) FILTER (WHERE a.ag_eslesti = false)::int AS farkli_ag,
                 count(a.*) FILTER (WHERE a.tip = 'AGENT_STOP')::int AS durdurma
          FROM unnest(${ids}::uuid[], ${sql.param(reqs.map((r) => r.window.baslangic.toISOString()))}::timestamptz[],
                      ${sql.param(reqs.map((r) => r.window.bitis.toISOString()))}::timestamptz[]) AS w(id, ws, we)
          JOIN agent_events a ON a.employee_id = w.id AND a.cihaz_zamani >= w.ws AND a.cihaz_zamani < w.we
          GROUP BY w.id`,
    ),
    // Takvim yılında tarihe kadar haftalık 45 saati aşan net çalışmanın toplamı (sn); yalnızca TR.
    tr.length
      ? queryRows<{ employee_id: string; sn: string | null }>(
          db,
          sql`SELECT employee_id, sum(greatest(0, w - ${WEEKLY_LIMIT_SN})) AS sn FROM (
                SELECT employee_id, date_trunc('week', is_gunu) AS hafta, sum(coalesce(net_calisma_sn, 0)) AS w
                FROM daily_summaries
                WHERE employee_id = ANY(${sql.param(tr)}::uuid[])
                  AND is_gunu >= date_trunc('year', ${tarih}::date) AND is_gunu <= ${tarih}::date
                GROUP BY 1, 2) h
              GROUP BY employee_id`,
        )
      : Promise.resolve([]),
    breakAllowances(db, emps.map((e) => e.id), tarih),
  ]);
  const plan = new Map(planlar.map((p) => [p.employee_id, p.girildi]));
  const olay = new Map(olaylar.map((o) => [o.employee_id, o]));
  const fazla = new Map(yillik.map((y) => [y.employee_id, Number(y.sn ?? 0)]));

  const sonuc = await mapLimit(emps, COMPUTE_CONCURRENCY, async (emp) => {
    const takvim = takvimler.get(emp.id)!;
    const { result, closed, calendar, fieldIntervals } = await computeEmployeeDay(db, emp, tarih, now, takvim);
    const t = result.totals;
    const molaHakkiDk = molalar.get(emp.id) ?? null;
    return dayExceptions({
      now,
      closed,
      expected: calendar.mesai ? subtract(calendar.mesai, calendar.calisilmayan) : [],
      gelis: t.gelis,
      cikis: t.cikis,
      tahminiCikis: t.tahminiCikis,
      devamEdiyor: t.devamEdiyor,
      aciklanmamisSn: t.aciklanmamisSn,
      netCalismaSn: t.netCalismaSn,
      gunlukSinirAsildi: t.gunlukSinirAsildi,
      planGirildi: plan.get(emp.id) ?? false,
      planDeadline: zonedToUtc(tarih, PLAN_DEADLINE_LOCAL, emp.saatDilimi),
      sahaGunu: fieldIntervals.length > 0,
      farkliAgOlay: olay.get(emp.id)?.farkli_ag ?? 0,
      ajanDurdurma: olay.get(emp.id)?.durdurma ?? 0,
      yillikFazlaSn: emp.ulke === "TR" ? (fazla.get(emp.id) ?? 0) : null,
      molaSn: t.molaSn,
      molaHakkiSn: molaHakkiDk === null ? null : molaHakkiDk * 60,
      esnek: emp.esnek ?? false,
    });
  });
  return new Map(emps.map((emp, i) => [emp.id, sonuc[i]!]));
}
