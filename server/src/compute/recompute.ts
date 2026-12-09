/**
 * Günlük hesaplamanın veritabanı tarafı: girdileri okur, `computeDay` ile hesaplar,
 * `time_entries` ve `daily_summaries` satırlarını yeniden yazar.
 * Türetilmiş tablolar her zaman ham olaylardan ve çalışan girdilerinden yeniden üretilebilir.
 */
import { sql } from "drizzle-orm";
import { employeeForDay, loadShiftsForDays, withShift } from "./shifts.js";
import type { AgentEventType } from "@gtts/api";
import { queryRows, type Db } from "../db/client.js";
import { BOUNDARY_REACH_MS, type RawEvent } from "./activity.js";
import { dayCalendar, type DayCalendar, type HolidayInput, type LeaveInput } from "./calendar.js";
import { computeDay, type DayResult } from "./day.js";
import { applyOverrides, personalWindow } from "./collection.js";
import { meetingEnd } from "./meetings.js";
import { enqueueDates } from "./queue.js";
import { addDays, businessDayWindow, localRange, type Interval } from "./tz.js";

/** Gün kapandıktan sonra geç gelen olaylar için bekleme payı. */
export const CLOSE_GRACE_MS = 30 * 60 * 1000;
/** Pencereden önce açılmış oturumları yakalamak için geriye bakılan süre. */
const LOOKBACK_MS = 24 * 60 * 60 * 1000;

export interface EmployeeRow {
  id: string;
  saatDilimi: string;
  mesaiBaslangic: string | null;
  mesaiBitis: string | null;
  calismaGunleri: number[];
  ulke: string;
  officeId: number | null;
  ogleBaslangic: string | null;
  ogleBitis: string | null;
  ofisSaatDilimi: string | null;
  /** Esnek mesai: geç gelme ve erken çıkma istisnası üretilmez. */
  esnek?: boolean;
  /** Serbest uzman (0047_calisma_turu.sql): günlük hesabı ve istisnası yoktur. */
  serbest?: boolean;
}

export function isDayClosed(window: Interval, now: Date): boolean {
  return now.getTime() >= window.bitis.getTime() + CLOSE_GRACE_MS;
}

const rows = queryRows;

const EMPLOYEE_SELECT = sql`
  SELECT e.id, e.saat_dilimi AS "saatDilimi",
         e.mesai_baslangic::text AS "mesaiBaslangic", e.mesai_bitis::text AS "mesaiBitis",
         e.calisma_gunleri AS "calismaGunleri", e.ulke, e.office_id AS "officeId",
         o.ogle_baslangic::text AS "ogleBaslangic", o.ogle_bitis::text AS "ogleBitis",
         o.saat_dilimi AS "ofisSaatDilimi", e.esnek_mesai AS esnek, e.calisma_turu <> 'TAM_ZAMANLI' AS serbest
  FROM employees e LEFT JOIN offices o ON o.id = e.office_id`;

export async function loadEmployee(db: Db, employeeId: string): Promise<EmployeeRow | null> {
  const [row] = await rows<EmployeeRow>(db, sql`${EMPLOYEE_SELECT} WHERE e.id = ${employeeId}`);
  return row ?? null;
}

/** Birden çok çalışan, tek sorguyla (olmayan kimlikler sonuçta yer almaz). */
export async function loadEmployees(db: Db, employeeIds: readonly string[]): Promise<EmployeeRow[]> {
  if (employeeIds.length === 0) return [];
  return rows<EmployeeRow>(db, sql`${EMPLOYEE_SELECT} WHERE e.id = ANY(${sql.param(employeeIds)}::uuid[])`);
}

/** Çalışanın ofisinin o günkü öğle arası penceresi (ofisin saat dilimiyle). */
export function lunchWindow(emp: EmployeeRow, isGunu: string): Interval | null {
  return emp.ogleBaslangic && emp.ogleBitis
    ? localRange(isGunu, emp.ogleBaslangic, emp.ogleBitis, emp.ofisSaatDilimi ?? emp.saatDilimi)
    : null;
}

/** Bir günün beklenen çalışma takvimi: tatiller, onaylı izin/rapor ve saha aralıkları. */
export async function loadDayCalendar(
  db: Db,
  emp: EmployeeRow,
  isGunu: string,
  window: Interval,
): Promise<{ calendar: DayCalendar; fieldIntervals: Interval[] }> {
  return (await loadDayCalendars(db, [{ emp, isGunu, window }])).get(emp.id)!;
}

export interface DayCalendarRequest {
  emp: EmployeeRow;
  isGunu: string;
  window: Interval;
}

/**
 * Birden çok kişinin birer günlük takvimi, kişi sayısından bağımsız dört sorguyla (sağlık denetimi bir
 * ofisin herkesini her dakika okur). Kişi başına koşullar tek kişilik okumayla aynıdır; tek kişi de
 * buradan okunur. Her kişi en fazla bir kez verilir; sonuç kişi kimliğine göredir.
 */
export async function loadDayCalendars(
  db: Db,
  reqs: readonly DayCalendarRequest[],
): Promise<Map<string, { calendar: DayCalendar; fieldIntervals: Interval[] }>> {
  if (reqs.length === 0) return new Map();
  const ids = sql.param(reqs.map((r) => r.emp.id));
  const days = sql.param(reqs.map((r) => r.isGunu));
  const ws = sql.param(reqs.map((r) => r.window.baslangic.toISOString()));
  const we = sql.param(reqs.map((r) => r.window.bitis.toISOString()));
  const [fieldDays, holidays, leaves, shifts] = await Promise.all([
    rows<{ employee_id: string; baslangic: Date; bitis: Date }>(
      db,
      sql`SELECT w.id AS employee_id, lower(f.r) AS baslangic, upper(f.r) AS bitis
          FROM unnest(${ids}::uuid[], ${ws}::timestamptz[], ${we}::timestamptz[]) AS w(id, ws, we)
          JOIN LATERAL (SELECT coalesce(gerceklesen, planlanan) AS r FROM field_days
                        WHERE employee_id = w.id AND durum = 'ONAYLANDI') f ON f.r && tstzrange(w.ws, w.we)`,
    ),
    rows<HolidayInput & { employee_id: string }>(
      db,
      sql`SELECT w.id AS employee_id, h.kapsam, h.baslangic_saati::text AS "baslangicSaati"
          FROM unnest(${ids}::uuid[], ${days}::date[], ${sql.param(reqs.map((r) => r.emp.ulke))}::text[],
                      ${sql.param(reqs.map((r) => r.emp.officeId))}::smallint[]) AS w(id, tarih, ulke, office_id)
          JOIN holidays h ON h.aktif AND h.tarih = w.tarih AND h.ulke = w.ulke
                         AND (h.office_id IS NULL OR h.office_id IS NOT DISTINCT FROM w.office_id)`,
    ),
    rows<{ employee_id: string; baslangic: Date; bitis: Date; birim: LeaveInput["birim"]; ozelNitelikli: boolean }>(
      db,
      // Rapor, İK onaylayana kadar da izinli sayılır (şartname: onaylanana kadar "İzinli" görünür).
      sql`SELECT w.id AS employee_id, r.baslangic, r.bitis, t.birim, t.ozel_nitelikli AS "ozelNitelikli"
          FROM unnest(${ids}::uuid[], ${ws}::timestamptz[], ${we}::timestamptz[]) AS w(id, ws, we)
          JOIN leave_requests r ON r.employee_id = w.id
          JOIN leave_types t ON t.id = r.leave_type_id
          WHERE (r.durum = 'ONAYLANDI' OR (r.durum = 'BEKLIYOR' AND t.ozel_nitelikli))
            AND r.baslangic < w.we AND r.bitis > w.ws`,
    ),
    loadShiftsForDays(db, reqs.map((r) => ({ employeeId: r.emp.id, tarih: r.isGunu }))),
  ]);
  const byEmployee = <T extends { employee_id: string }>(list: T[]) => {
    const m = new Map<string, T[]>();
    for (const x of list) m.set(x.employee_id, [...(m.get(x.employee_id) ?? []), x]);
    return (id: string) => m.get(id) ?? [];
  };
  const [fieldOf, holidaysOf, leavesOf] = [byEmployee(fieldDays), byEmployee(holidays), byEmployee(leaves)];
  const out = new Map<string, { calendar: DayCalendar; fieldIntervals: Interval[] }>();
  for (const { emp, isGunu, window } of reqs) {
    const fieldIntervals = fieldOf(emp.id).map((f) => ({ baslangic: f.baslangic, bitis: f.bitis }));
    const calendar = dayCalendar(
      isGunu,
      window,
      withShift(emp, isGunu, shifts.get(emp.id)),
      holidaysOf(emp.id).map((h) => ({ kapsam: h.kapsam, baslangicSaati: h.baslangicSaati })),
      leavesOf(emp.id).map((l) => ({ aralik: { baslangic: l.baslangic, bitis: l.bitis }, birim: l.birim, ozelNitelikli: l.ozelNitelikli })),
      fieldIntervals,
    );
    out.set(emp.id, { calendar, fieldIntervals });
  }
  return out;
}

/**
 * Bir çalışanın bir iş gününü hesaplar (yazmaz). `now` gün içindeyse o ana kadar hesaplanır. `takvim`:
 * çok kişiyi birden okuyan çağıran (loadDayCalendars) günün takvimini hazır verebilir.
 */
export async function computeEmployeeDay(
  db: Db,
  emp: EmployeeRow,
  isGunu: string,
  now: Date,
  takvim?: { calendar: DayCalendar; fieldIntervals: Interval[] },
): Promise<{ result: DayResult; window: Interval; closed: boolean; calendar: DayCalendar; fieldIntervals: Interval[] }> {
  const window = businessDayWindow(isGunu, emp.saatDilimi);
  const closed = isDayClosed(window, now);
  // 05:00'i aşan çalışma en fazla BOUNDARY_REACH_MS sonra belli olur (bkz. dayBoundary); girdiler o kadar geniş okunur.
  const sonAn = new Date(window.bitis.getTime() + BOUNDARY_REACH_MS);
  const asOf = now < sonAn ? now : sonAn;
  const from = new Date(window.baslangic.getTime() - LOOKBACK_MS);
  const ws = new Date(window.baslangic.getTime() - BOUNDARY_REACH_MS).toISOString();
  const we = sonAn.toISOString();

  const [events, timer, classifications, meetings, allocations, { calendar, fieldIntervals }, mesaiFix] = await Promise.all([
    rows<{ deviceId: string; tip: AgentEventType; zaman: Date; officeId: number | null }>(
      db,
      sql`SELECT device_id AS "deviceId", tip, cihaz_zamani AS zaman, office_id AS "officeId"
          FROM agent_events
          WHERE employee_id = ${emp.id} AND cihaz_zamani >= ${from.toISOString()} AND cihaz_zamani <= ${asOf.toISOString()}`,
    ),
    // Önceki günden kalan zamanlayıcı okunmaz: zamanlayıcı iş günü sınırını geçmez.
    rows<{ taskId: string | null; zaman: Date }>(
      db,
      sql`SELECT task_id AS "taskId", cihaz_zamani AS zaman FROM timer_events
          WHERE employee_id = ${emp.id} AND cihaz_zamani >= ${ws} AND cihaz_zamani < ${we}`,
    ),
    rows<{ baslangic: Date; bitis: Date; kategori: "TOPLANTI" | "MOLA" | "DIGER"; zaman: Date }>(
      db,
      sql`SELECT lower(aralik) AS baslangic, upper(aralik) AS bitis, kategori, zaman FROM classifications
          WHERE employee_id = ${emp.id} AND aralik && tstzrange(${ws}, ${we})`,
    ),
    rows<{ id: string; baslangic: Date; bitis: Date }>(
      db,
      // Çakışan toplantılarda önce başlayan esas alınır (hesaplama ilk eşleşeni seçer).
      sql`SELECT id, baslangic, ${meetingEnd} AS bitis FROM calendar_events
          WHERE employee_id = ${emp.id} AND baslangic < ${we} AND ${meetingEnd} > ${ws}
          ORDER BY baslangic, id`,
    ),
    rows<{ baslangic: Date; bitis: Date; taskId: string; zaman: Date }>(
      db,
      sql`SELECT lower(aralik) AS baslangic, upper(aralik) AS bitis, task_id AS "taskId", zaman FROM allocations
          WHERE employee_id = ${emp.id} AND is_gunu = ${isGunu}`,
    ),
    takvim ?? loadDayCalendar(db, emp, isGunu, window),
    rows<{ gelis: string | null; cikis: string | null }>(
      db,
      sql`SELECT yeni_deger->>'gelis' AS gelis, yeni_deger->>'cikis' AS cikis FROM corrections
          WHERE employee_id = ${emp.id} AND is_gunu = ${isGunu} AND tur = 'MESAI' AND durum = 'ONAYLANDI'
          ORDER BY karar_zamani DESC LIMIT 1`,
    ),
  ]);

  const lunch = lunchWindow(emp, isGunu);
  const fix = mesaiFix[0];

  const result = computeDay({
    window,
    asOf,
    events: events as RawEvent[],
    timer,
    classifications: classifications.map((c) => ({
      aralik: { baslangic: c.baslangic, bitis: c.bitis },
      kategori: c.kategori,
      zaman: c.zaman,
    })),
    meetings: meetings.map((m) => ({ id: m.id, aralik: { baslangic: m.baslangic, bitis: m.bitis } })),
    fieldDays: fieldIntervals,
    allocations: allocations.map((a) => ({
      aralik: { baslangic: a.baslangic, bitis: a.bitis },
      taskId: a.taskId,
      zaman: a.zaman,
    })),
    lunch,
    calendar,
    mesaiDuzeltme: fix ? { gelis: fix.gelis ? new Date(fix.gelis) : null, cikis: fix.cikis ? new Date(fix.cikis) : null } : null,
  });
  return { result, window, closed, calendar, fieldIntervals };
}

/**
 * Kapanmış bir günü hesaplar ve türetilmiş tablolara yazar. Aynı kişinin eşzamanlı hesaplamaları
 * advisory lock ile sıraya girer (komşu günlerin sınırı birbirini etkiler). Gün kapanmadıysa hiçbir
 * şey yazmaz ve false döner.
 */
export async function recomputeDay(db: Db, employeeId: string, isGunu: string, now = new Date()): Promise<boolean> {
  const emp = await loadEmployee(db, employeeId);
  // Serbest uzmanın günü hesaplanmaz: mesaisi ve izlenen olayı yoktur.
  if (!emp || emp.serbest) return false;
  const { result, closed } = await computeEmployeeDay(db, emp, isGunu, now);
  if (!closed) return false;
  const t = result.totals;

  await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`gun-hesabi:${employeeId}`}))`);
    await tx.execute(sql`DELETE FROM time_entries WHERE employee_id = ${employeeId} AND is_gunu = ${isGunu}`);
    if (t.gelis && t.cikis && result.entries.length > 0) {
      // Gün sınırı kaydıysa (05:00'i aşan çalışma) komşu günün eski aralıkları bu günle çakışabilir:
      // silinir ve komşu gün yeni sınırla yeniden hesaplanmak üzere kuyruğa yazılır.
      const { rows: komsu } = await tx.execute<{ is_gunu: string }>(sql`
        DELETE FROM time_entries
        WHERE employee_id = ${employeeId} AND is_gunu <> ${isGunu}::date
          AND tstzrange(baslangic, bitis) && tstzrange(${t.gelis.toISOString()}::timestamptz, ${t.cikis.toISOString()}::timestamptz)
        RETURNING is_gunu::text AS is_gunu`);
      await enqueueDates(tx, employeeId, [...new Set(komsu.map((k) => k.is_gunu))]);
    }
    if (result.entries.length > 0) {
      const values = result.entries.map(
        (e) =>
          sql`(${e.baslangic.toISOString()}::timestamptz, ${e.bitis.toISOString()}::timestamptz, ${e.kategori}, ${e.taskId}::uuid, ${e.calendarEventId}::uuid)`,
      );
      // Her aralık, o tarihte çalışanın üyesi olduğu birime yazılır (ekip değişince geçmiş kaymaz).
      await tx.execute(sql`
        INSERT INTO time_entries (employee_id, is_gunu, baslangic, bitis, kategori, task_id, calendar_event_id, unit_id)
        SELECT ${employeeId}, ${isGunu}::date, v.baslangic, v.bitis, v.kategori, v.task_id, v.calendar_event_id,
               (SELECT m.unit_id FROM unit_memberships m
                WHERE m.employee_id = ${employeeId} AND m.baslangic <= ${isGunu}::date
                  AND (m.bitis IS NULL OR m.bitis > ${isGunu}::date) LIMIT 1)
        FROM (VALUES ${sql.join(values, sql`, `)}) AS v (baslangic, bitis, kategori, task_id, calendar_event_id)`);
    }
    await tx.execute(sql`
      INSERT INTO daily_summaries (employee_id, is_gunu, gelis, cikis, tahmini_cikis, ofis, gun_durumu,
        mesai_sn, net_calisma_sn, aktif_sn, toplanti_sn, mola_sn, saha_sn, diger_sn, aciklanmamis_sn,
        gorev_orani, beklenen_sn, tatil_calismasi_sn, gunluk_sinir_asildi, hesaplama_zamani)
      VALUES (${employeeId}, ${isGunu}::date, ${t.gelis?.toISOString() ?? null}::timestamptz,
        ${t.cikis?.toISOString() ?? null}::timestamptz, ${t.tahminiCikis},
        (SELECT ad FROM offices WHERE id = ${t.gelisOfisi}::smallint), ${t.gunDurumu},
        ${t.mesaiSn}, ${t.netCalismaSn}, ${t.aktifSn}, ${t.toplantiSn}, ${t.molaSn}, ${t.sahaSn}, ${t.digerSn},
        ${t.aciklanmamisSn}, ${t.gorevOrani}, ${t.beklenenSn}, ${t.tatilCalismasiSn}, ${t.gunlukSinirAsildi}, now())
      ON CONFLICT (employee_id, is_gunu) DO UPDATE SET
        gelis = EXCLUDED.gelis, cikis = EXCLUDED.cikis, tahmini_cikis = EXCLUDED.tahmini_cikis,
        ofis = EXCLUDED.ofis, gun_durumu = EXCLUDED.gun_durumu, mesai_sn = EXCLUDED.mesai_sn,
        net_calisma_sn = EXCLUDED.net_calisma_sn, aktif_sn = EXCLUDED.aktif_sn,
        toplanti_sn = EXCLUDED.toplanti_sn, mola_sn = EXCLUDED.mola_sn, saha_sn = EXCLUDED.saha_sn,
        diger_sn = EXCLUDED.diger_sn, aciklanmamis_sn = EXCLUDED.aciklanmamis_sn,
        gorev_orani = EXCLUDED.gorev_orani, beklenen_sn = EXCLUDED.beklenen_sn,
        tatil_calismasi_sn = EXCLUDED.tatil_calismasi_sn,
        gunluk_sinir_asildi = EXCLUDED.gunluk_sinir_asildi, hesaplama_zamani = EXCLUDED.hesaplama_zamani`);
  });
  return true;
}

/** Kişisel cihazın [from, to] iş günleri arasındaki toplama pencereleri (sıralı); "Güne başla" ve "Günü kapat" dahil. */
export async function personalWindows(db: Db, emp: EmployeeRow, from: string, to: string): Promise<Interval[]> {
  const overrides = await rows<{ is_gunu: string; tur: "BASLAT" | "KAPAT"; zaman: Date }>(
    db,
    sql`SELECT is_gunu::text, tur, zaman FROM collection_overrides
        WHERE employee_id = ${emp.id} AND is_gunu BETWEEN ${from}::date AND ${to}::date`,
  );
  const out: Interval[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) {
    const day = businessDayWindow(d, emp.saatDilimi);
    const { calendar } = await loadDayCalendar(db, emp, d, day);
    out.push(...applyOverrides(personalWindow(d, await employeeForDay(db, emp, d), calendar), day, overrides.filter((o) => o.is_gunu === d)));
  }
  return out;
}
