/**
 * Günlük hesaplamanın veritabanı tarafı: girdileri okur, `computeDay` ile hesaplar,
 * `time_entries` ve `daily_summaries` satırlarını yeniden yazar.
 * Türetilmiş tablolar her zaman ham olaylardan ve çalışan girdilerinden yeniden üretilebilir.
 */
import { sql } from "drizzle-orm";
import { employeeForDay } from "./shifts.js";
import type { AgentEventType } from "@gtts/api";
import { queryRows, type Db } from "../db/client.js";
import type { RawEvent } from "./activity.js";
import { dayCalendar, type DayCalendar, type HolidayInput, type LeaveInput } from "./calendar.js";
import { computeDay, type DayResult } from "./day.js";
import { applyOverrides, personalWindow } from "./collection.js";
import { meetingEnd } from "./meetings.js";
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
}

export function isDayClosed(window: Interval, now: Date): boolean {
  return now.getTime() >= window.bitis.getTime() + CLOSE_GRACE_MS;
}

const rows = queryRows;

export async function loadEmployee(db: Db, employeeId: string): Promise<EmployeeRow | null> {
  const [row] = await rows<EmployeeRow>(
    db,
    sql`SELECT e.id, e.saat_dilimi AS "saatDilimi",
               e.mesai_baslangic::text AS "mesaiBaslangic", e.mesai_bitis::text AS "mesaiBitis",
               e.calisma_gunleri AS "calismaGunleri", e.ulke, e.office_id AS "officeId",
               o.ogle_baslangic::text AS "ogleBaslangic", o.ogle_bitis::text AS "ogleBitis",
               o.saat_dilimi AS "ofisSaatDilimi", e.esnek_mesai AS esnek
        FROM employees e LEFT JOIN offices o ON o.id = e.office_id
        WHERE e.id = ${employeeId}`,
  );
  return row ?? null;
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
  const ws = window.baslangic.toISOString();
  const we = window.bitis.toISOString();
  const [fieldDays, holidays, leaves, gunluk] = await Promise.all([
    rows<{ baslangic: Date; bitis: Date }>(
      db,
      sql`SELECT lower(r) AS baslangic, upper(r) AS bitis
          FROM (SELECT coalesce(gerceklesen, planlanan) AS r FROM field_days
                WHERE employee_id = ${emp.id} AND durum = 'ONAYLANDI') f
          WHERE r && tstzrange(${ws}, ${we})`,
    ),
    rows<HolidayInput>(
      db,
      sql`SELECT kapsam, baslangic_saati::text AS "baslangicSaati" FROM holidays
          WHERE aktif AND tarih = ${isGunu} AND ulke = ${emp.ulke}
            AND (office_id IS NULL OR office_id IS NOT DISTINCT FROM ${emp.officeId})`,
    ),
    rows<{ baslangic: Date; bitis: Date; birim: LeaveInput["birim"]; ozelNitelikli: boolean }>(
      db,
      // Rapor, İK onaylayana kadar da izinli sayılır (şartname: onaylanana kadar "İzinli" görünür).
      sql`SELECT r.baslangic, r.bitis, t.birim, t.ozel_nitelikli AS "ozelNitelikli"
          FROM leave_requests r JOIN leave_types t ON t.id = r.leave_type_id
          WHERE r.employee_id = ${emp.id}
            AND (r.durum = 'ONAYLANDI' OR (r.durum = 'BEKLIYOR' AND t.ozel_nitelikli))
            AND r.baslangic < ${we} AND r.bitis > ${ws}`,
    ),
    employeeForDay(db, emp, isGunu),
  ]);
  const fieldIntervals = fieldDays.map((f) => ({ baslangic: f.baslangic, bitis: f.bitis }));
  const calendar = dayCalendar(
    isGunu,
    window,
    gunluk,
    holidays,
    leaves.map((l) => ({ aralik: { baslangic: l.baslangic, bitis: l.bitis }, birim: l.birim, ozelNitelikli: l.ozelNitelikli })),
    fieldIntervals,
  );
  return { calendar, fieldIntervals };
}

/** Bir çalışanın bir iş gününü hesaplar (yazmaz). `now` gün içindeyse o ana kadar hesaplanır. */
export async function computeEmployeeDay(
  db: Db,
  emp: EmployeeRow,
  isGunu: string,
  now: Date,
): Promise<{ result: DayResult; window: Interval; closed: boolean; calendar: DayCalendar }> {
  const window = businessDayWindow(isGunu, emp.saatDilimi);
  const closed = isDayClosed(window, now);
  const asOf = now < window.bitis ? now : window.bitis;
  const from = new Date(window.baslangic.getTime() - LOOKBACK_MS);
  const ws = window.baslangic.toISOString();
  const we = window.bitis.toISOString();

  const [events, timer, classifications, meetings, allocations, { calendar, fieldIntervals }, mesaiFix] = await Promise.all([
    rows<{ deviceId: string; tip: AgentEventType; zaman: Date; officeId: number | null }>(
      db,
      sql`SELECT device_id AS "deviceId", tip, cihaz_zamani AS zaman, office_id AS "officeId"
          FROM agent_events
          WHERE employee_id = ${emp.id} AND cihaz_zamani >= ${from.toISOString()} AND cihaz_zamani <= ${asOf.toISOString()}`,
    ),
    rows<{ taskId: string | null; zaman: Date }>(
      db,
      sql`(SELECT task_id AS "taskId", cihaz_zamani AS zaman FROM timer_events
           WHERE employee_id = ${emp.id} AND cihaz_zamani < ${ws} ORDER BY cihaz_zamani DESC LIMIT 1)
          UNION ALL
          (SELECT task_id, cihaz_zamani FROM timer_events
           WHERE employee_id = ${emp.id} AND cihaz_zamani >= ${ws} AND cihaz_zamani < ${we})`,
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
    loadDayCalendar(db, emp, isGunu, window),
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
  return { result, window, closed, calendar };
}

/**
 * Kapanmış bir günü hesaplar ve türetilmiş tablolara yazar. Aynı gün için eşzamanlı
 * hesaplamalar advisory lock ile sıraya girer. Gün kapanmadıysa hiçbir şey yazmaz ve false döner.
 */
export async function recomputeDay(db: Db, employeeId: string, isGunu: string, now = new Date()): Promise<boolean> {
  const emp = await loadEmployee(db, employeeId);
  if (!emp) return false;
  const { result, closed } = await computeEmployeeDay(db, emp, isGunu, now);
  if (!closed) return false;
  const t = result.totals;

  await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${employeeId}), hashtext(${isGunu}))`);
    await tx.execute(sql`DELETE FROM time_entries WHERE employee_id = ${employeeId} AND is_gunu = ${isGunu}`);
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
