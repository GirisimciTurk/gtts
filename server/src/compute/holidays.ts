/**
 * Tatil takvimi: sabit tarihli resmi tatiller, takvimin açılışı ve bir değişikliğin etkileri.
 * Şartname v2 → Resmi tatil takvimi; Yıllık izin bakiyesi ("tatiller izinden sayılmaz").
 *
 * - Takvim ülke ve yıl başınadır (`holiday_calendars`). Türkiye takvimi ilk açıldığında sabit tarihli
 *   tatiller eklenir (`onaylayan` boş: sistem). Açılış bir kez olur; İK'nın kaldırdığı tatil geri gelmez.
 * - Bir tarihteki tatil eklenir, kaldırılır ya da değişirse o tarihte etkilenen çalışanların kapanmış
 *   günleri yeniden hesaplanır ve o tarihi içeren bekleyen ya da onaylı izinlerin düşülen günü yeniden
 *   bulunur. Onaylı izinde fark bakiyeye düzeltme hareketiyle yansır.
 */
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { loadShifts, withShift } from "./shifts.js";
import type { Db } from "../db/client.js";
import { audit } from "../audit.js";
import { HALF_DAY_HOLIDAY_START } from "./calendar.js";
import { addDays, isoWeekday, zonedToUtc } from "./tz.js";
import type { EmployeeRow } from "./recompute.js";

type Executor = Pick<Db, "execute">;

export interface FixedHoliday {
  ay_gun: string;
  ad: string;
  kapsam: "TAM" | "OGLEDEN_SONRA";
  baslangic_saati: string | null;
}

/** Türkiye'nin sabit tarihli resmi tatilleri (2429 sayılı Kanun). Dini bayramları İK her yıl girer. */
export const TR_FIXED_HOLIDAYS: readonly FixedHoliday[] = [
  { ay_gun: "01-01", ad: "Yılbaşı", kapsam: "TAM", baslangic_saati: null },
  { ay_gun: "04-23", ad: "Ulusal Egemenlik ve Çocuk Bayramı", kapsam: "TAM", baslangic_saati: null },
  { ay_gun: "05-01", ad: "Emek ve Dayanışma Günü", kapsam: "TAM", baslangic_saati: null },
  { ay_gun: "05-19", ad: "Atatürk'ü Anma, Gençlik ve Spor Bayramı", kapsam: "TAM", baslangic_saati: null },
  { ay_gun: "07-15", ad: "Demokrasi ve Millî Birlik Günü", kapsam: "TAM", baslangic_saati: null },
  { ay_gun: "08-30", ad: "Zafer Bayramı", kapsam: "TAM", baslangic_saati: null },
  { ay_gun: "10-28", ad: "Cumhuriyet Bayramı Arifesi", kapsam: "OGLEDEN_SONRA", baslangic_saati: HALF_DAY_HOLIDAY_START },
  { ay_gun: "10-29", ad: "Cumhuriyet Bayramı", kapsam: "TAM", baslangic_saati: null },
];

/** Değişen bir tatil: tarih ve uygulandığı ofis (null: bütün şirket). */
export interface HolidayChange {
  tarih: string;
  officeId: number | null;
}

/**
 * Takvimi açar (yoksa). Türkiye için sabit tatilleri ekler ve etkilerini uygular.
 * Döner: takvim bu çağrıda mı açıldı.
 */
export async function ensureCalendar(db: Db, yil: number, ulke: string): Promise<boolean> {
  return db.transaction(async (tx) => {
    const res = await tx.execute(sql`
      INSERT INTO holiday_calendars (yil, ulke) VALUES (${yil}, ${ulke}) ON CONFLICT DO NOTHING RETURNING yil`);
    if (!res.rowCount) return false;
    if (ulke !== "TR") return true;
    const changes: HolidayChange[] = [];
    for (const h of TR_FIXED_HOLIDAYS) {
      const tarih = `${yil}-${h.ay_gun}`;
      const ins = await tx.execute(sql`
        INSERT INTO holidays (id, tarih, ad, kapsam, baslangic_saati, office_id, tur, ulke)
        VALUES (${randomUUID()}, ${tarih}, ${h.ad}, ${h.kapsam}, ${h.baslangic_saati}, NULL, 'RESMI', 'TR')
        ON CONFLICT DO NOTHING RETURNING id`);
      if (ins.rowCount) changes.push({ tarih, officeId: null });
    }
    await applyHolidayChanges(tx, ulke, changes, null);
    return true;
  });
}

export interface LeaveAdjustment {
  id: string;
  employee_id: string;
  onceki_gun: number;
  yeni_gun: number;
}

/**
 * Değişen tarihlerin etkileri (aynı işlemde): günleri yeniden hesaplama kuyruğu ve izin düşümleri.
 * `yapan` null ise (sistem açılışı) denetim kaydı yazılmaz.
 */
export async function applyHolidayChanges(
  tx: Executor,
  ulke: string,
  changes: readonly HolidayChange[],
  yapan: string | null,
): Promise<LeaveAdjustment[]> {
  if (changes.length === 0) return [];
  const tarihler = sql.param(changes.map((c) => c.tarih));
  const ofisler = sql.param(changes.map((c) => c.officeId));
  const degisen = sql`unnest(${tarihler}::date[], ${ofisler}::smallint[]) AS c (tarih, office_id)`;

  // Özeti olan (hesaplanmış) günler yeniden hesaplanır. Özeti henüz olmayan kapanmış günleri günlük iş
  // zaten ekler; bugün canlı hesaplanır; gelecek günlerin özeti yoktur.
  await tx.execute(sql`
    INSERT INTO recompute_queue (employee_id, is_gunu)
    SELECT DISTINCT s.employee_id, s.is_gunu
    FROM ${degisen}
    JOIN employees e ON e.ulke = ${ulke} AND (c.office_id IS NULL OR e.office_id = c.office_id)
    JOIN daily_summaries s ON s.employee_id = e.id AND s.is_gunu = c.tarih
    ON CONFLICT (employee_id, is_gunu) DO UPDATE SET eklenme = clock_timestamp()`);

  // Değişen bir tarihi içeren, bakiyeden düşen gün ya da yarım gün izinler.
  const { rows } = await tx.execute<{
    id: string; employee_id: string; durum: "BEKLIYOR" | "ONAYLANDI"; birim: "GUN" | "YARIM_GUN"; dusulen_gun: string;
    ilk: string; son: string; bitis_epoch: number;
    saat_dilimi: string; mesai_baslangic: string | null; mesai_bitis: string | null; calisma_gunleri: string; office_id: number | null;
  }>(sql`
    SELECT DISTINCT r.id, r.employee_id, r.durum, t.birim, r.dusulen_gun::text AS dusulen_gun,
           ((r.baslangic AT TIME ZONE e.saat_dilimi) - interval '5 hours')::date::text AS ilk,
           ((r.bitis AT TIME ZONE e.saat_dilimi) - interval '5 hours 1 microsecond')::date::text AS son,
           extract(epoch FROM r.bitis)::float8 AS bitis_epoch,
           e.saat_dilimi, e.mesai_baslangic::text AS mesai_baslangic, e.mesai_bitis::text AS mesai_bitis,
           array_to_json(e.calisma_gunleri)::text AS calisma_gunleri, e.office_id
    FROM leave_requests r
    JOIN leave_types t ON t.id = r.leave_type_id AND t.birim IN ('GUN', 'YARIM_GUN')
    JOIN employees e ON e.id = r.employee_id AND e.ulke = ${ulke}
    JOIN ${degisen} ON (c.office_id IS NULL OR e.office_id = c.office_id)
      AND c.tarih BETWEEN ((r.baslangic AT TIME ZONE e.saat_dilimi) - interval '5 hours')::date
                      AND ((r.bitis AT TIME ZONE e.saat_dilimi) - interval '5 hours 1 microsecond')::date
    WHERE r.durum IN ('BEKLIYOR', 'ONAYLANDI') AND r.dusulen_gun IS NOT NULL
    ORDER BY r.id`);

  const out: LeaveAdjustment[] = [];
  for (const r of rows) {
    const emp: EmployeeRow = {
      id: r.employee_id, saatDilimi: r.saat_dilimi, mesaiBaslangic: r.mesai_baslangic, mesaiBitis: r.mesai_bitis,
      calismaGunleri: JSON.parse(r.calisma_gunleri) as number[], ulke, officeId: r.office_id,
      ogleBaslangic: null, ogleBitis: null, ofisSaatDilimi: null,
    };
    const shares = await workdayShares(tx, emp, r.ilk, r.son);
    let yeni: number;
    if (r.birim === "GUN") {
      yeni = [...shares.values()].reduce((s, x) => s + x, 0);
    } else {
      const share = shares.get(r.ilk) ?? 0;
      // Yarım gün tatilde: öğleden sonraki izin tatile denk gelir (düşmez), sabahki düşer.
      yeni = share === 0 ? 0 : share >= 1 ? 0.5 : new Date(r.bitis_epoch * 1000) > (await halfHolidayStart(tx, emp, r.ilk)) ? 0 : 0.5;
    }
    const onceki = Number(r.dusulen_gun);
    if (yeni === onceki) continue;
    await tx.execute(sql`UPDATE leave_requests SET dusulen_gun = ${yeni} WHERE id = ${r.id}`);
    if (r.durum === "ONAYLANDI") {
      await tx.execute(sql`
        INSERT INTO leave_balances (employee_id, hareket, gun, leave_request_id, gerekce)
        VALUES (${r.employee_id}, 'DUZELTME', ${onceki - yeni}, ${r.id}, 'Tatil takvimi değişikliği')`);
    }
    if (yapan) {
      await audit(tx, yapan, "IZIN_DUSUM_DUZELTME", `leave_request:${r.id}`, { calisan: r.employee_id, onceki_gun: onceki, yeni_gun: yeni });
    }
    out.push({ id: r.id, employee_id: r.employee_id, onceki_gun: onceki, yeni_gun: yeni });
  }
  return out;
}

/** O günkü yarım gün tatilin başladığı an (çalışanın saatiyle). */
async function halfHolidayStart(tx: Executor, emp: EmployeeRow, tarih: string): Promise<Date> {
  const { rows } = await tx.execute<{ saat: string | null }>(sql`
    SELECT min(baslangic_saati)::text AS saat FROM holidays
    WHERE aktif AND tarih = ${tarih} AND ulke = ${emp.ulke} AND kapsam = 'OGLEDEN_SONRA'
      AND (office_id IS NULL OR office_id IS NOT DISTINCT FROM ${emp.officeId})`);
  return zonedToUtc(tarih, rows[0]?.saat?.slice(0, 5) ?? HALF_DAY_HOLIDAY_START, emp.saatDilimi);
}

/** İstanbul saatiyle bugünün yılı ve ayı (takvim yılı ve aralık hatırlatması için). */
export function istanbulYearMonth(now: Date): { yil: number; ay: number } {
  const p = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Istanbul", year: "numeric", month: "2-digit" }).formatToParts(now);
  return { yil: Number(p.find((x) => x.type === "year")!.value), ay: Number(p.find((x) => x.type === "month")!.value) };
}

/** Günlük iş: Türkiye takviminin bu ve gelecek yılı açık olsun (sabit tatiller hazır gelir). */
export async function ensureUpcomingCalendars(db: Db, now: Date): Promise<void> {
  const { yil } = istanbulYearMonth(now);
  for (const y of [yil, yil + 1]) await ensureCalendar(db, y, "TR");
}

/** Bir günün bakiyeden düşülecek payı: çalışma günü değilse ya da tam gün tatilse 0, yarım gün tatilse 0,5. */
export async function workdayShares(db: Executor, emp: EmployeeRow, ilk: string, son: string): Promise<Map<string, number>> {
  // execute: bir işlemin içinden de çağrılır (queryRows havuzda, işlemin dışında çalışır).
  const { rows: holidays } = await db.execute<{ tarih: string; kapsam: "TAM" | "OGLEDEN_SONRA" }>(
    sql`SELECT tarih::text AS tarih, kapsam FROM holidays
        WHERE aktif AND tarih BETWEEN ${ilk}::date AND ${son}::date AND ulke = ${emp.ulke}
          AND (office_id IS NULL OR office_id IS NOT DISTINCT FROM ${emp.officeId})`,
  );
  const byDay = new Map<string, "TAM" | "OGLEDEN_SONRA">();
  for (const h of holidays) if (byDay.get(h.tarih) !== "TAM") byDay.set(h.tarih, h.kapsam);
  const vardiya = await loadShifts(db, emp.id, ilk, son);
  const out = new Map<string, number>();
  for (let d = ilk; d <= son; d = addDays(d, 1)) {
    const h = byDay.get(d);
    const gunluk = withShift(emp, d, vardiya.get(d));
    out.set(d, !gunluk.calismaGunleri.includes(isoWeekday(d)) || h === "TAM" ? 0 : h === "OGLEDEN_SONRA" ? 0.5 : 1);
  }
  return out;
}
