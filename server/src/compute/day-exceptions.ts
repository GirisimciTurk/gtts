/**
 * Bir çalışanın bir günü için istisnalar (veritabanından girdileri toplar, kuralları
 * compute/exceptions.ts uygular). İstisna ekranı ve bildirim işi aynı hesabı kullanır.
 */
import { sql } from "drizzle-orm";
import { queryRows, type Db } from "../db/client.js";
import { computeEmployeeDay, loadDayCalendar, loadEmployee } from "./recompute.js";
import { subtract } from "./intervals.js";
import { zonedToUtc } from "./tz.js";
import { dayExceptions, WEEKLY_LIMIT_SN, type DayException } from "./exceptions.js";
import { PLAN_DEADLINE_LOCAL } from "../routes/agent-day.js";

/** Takvim yılında tarihe kadar haftalık 45 saati aşan net çalışmanın toplamı (sn). */
async function yearlyOvertime(db: Db, employeeId: string, tarih: string): Promise<number> {
  const [r] = await queryRows<{ sn: string | null }>(
    db,
    sql`SELECT sum(greatest(0, w - ${WEEKLY_LIMIT_SN})) AS sn FROM (
          SELECT date_trunc('week', is_gunu) AS hafta, sum(coalesce(net_calisma_sn, 0)) AS w
          FROM daily_summaries
          WHERE employee_id = ${employeeId} AND is_gunu >= date_trunc('year', ${tarih}::date) AND is_gunu <= ${tarih}::date
          GROUP BY 1) h`,
  );
  return Number(r?.sn ?? 0);
}

/**
 * Günlük mola hakkı (dk): kişide tanımlıysa o, yoksa o günkü ekibinden yukarı doğru ilk tanımlı birim;
 * hiçbiri yoksa null (kural uygulanmaz).
 */
export async function breakAllowance(db: Db, employeeId: string, tarih: string): Promise<number | null> {
  const [r] = await queryRows<{ dk: number | null }>(
    db,
    sql`WITH RECURSIVE zincir AS (
          SELECT u.id, u.ust_birim_id, u.gunluk_mola_dk, 0 AS derinlik
          FROM unit_memberships m JOIN org_units u ON u.id = m.unit_id
          WHERE m.employee_id = ${employeeId} AND m.baslangic <= ${tarih}::date AND (m.bitis IS NULL OR m.bitis > ${tarih}::date)
          UNION ALL
          SELECT p.id, p.ust_birim_id, p.gunluk_mola_dk, z.derinlik + 1 FROM org_units p JOIN zincir z ON p.id = z.ust_birim_id
          WHERE z.derinlik < 20
        )
        SELECT coalesce(
          (SELECT gunluk_mola_dk FROM employees WHERE id = ${employeeId}),
          (SELECT gunluk_mola_dk FROM zincir WHERE gunluk_mola_dk IS NOT NULL ORDER BY derinlik LIMIT 1)
        )::int AS dk`,
  );
  return r?.dk ?? null;
}

/** Gün, kapanmamışsa `now` anına kadar hesaplanır. Çalışan yoksa null. */
export async function employeeDayExceptions(db: Db, employeeId: string, tarih: string, now: Date): Promise<DayException[] | null> {
  const emp = await loadEmployee(db, employeeId);
  if (!emp) return null;
  const { result, window, closed } = await computeEmployeeDay(db, emp, tarih, now);
  const { calendar, fieldIntervals } = await loadDayCalendar(db, emp, tarih, window);
  const ws = window.baslangic.toISOString();
  const we = window.bitis.toISOString();
  const [[plan], [olay], yillik] = await Promise.all([
    queryRows<{ girildi: boolean }>(
      db,
      sql`SELECT plan_zamani IS NOT NULL AS girildi FROM daily_plans WHERE employee_id = ${employeeId} AND is_gunu = ${tarih}::date`,
    ),
    queryRows<{ farkli_ag: number; durdurma: number }>(
      db,
      sql`SELECT count(*) FILTER (WHERE ag_eslesti = false)::int AS farkli_ag,
                 count(*) FILTER (WHERE tip = 'AGENT_STOP')::int AS durdurma
          FROM agent_events WHERE employee_id = ${employeeId} AND cihaz_zamani >= ${ws} AND cihaz_zamani < ${we}`,
    ),
    emp.ulke === "TR" ? yearlyOvertime(db, employeeId, tarih) : Promise.resolve(null),
  ]);
  const molaHakkiDk = await breakAllowance(db, employeeId, tarih);
  const t = result.totals;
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
    planGirildi: plan?.girildi ?? false,
    planDeadline: zonedToUtc(tarih, PLAN_DEADLINE_LOCAL, emp.saatDilimi),
    sahaGunu: fieldIntervals.length > 0,
    farkliAgOlay: olay?.farkli_ag ?? 0,
    ajanDurdurma: olay?.durdurma ?? 0,
    yillikFazlaSn: yillik,
    molaSn: t.molaSn,
    molaHakkiSn: molaHakkiDk === null ? null : molaHakkiDk * 60,
  });
}
