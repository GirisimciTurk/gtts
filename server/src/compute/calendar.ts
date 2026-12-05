/**
 * Beklenen çalışma takvimi: gün durumu ve beklenen süre.
 * Şartname v2 → Tatiller, izinler, raporlu günler ve saha günleri.
 */
import type { DayStatus } from "@gtts/api";
import { clip, subtract, totalMs, union, type Interval } from "./intervals.js";
import { isoWeekday, localRange, zonedToUtc } from "./tz.js";

/** Yarım gün resmi tatilin varsayılan başlangıcı (arife, 28 Ekim). */
export const HALF_DAY_HOLIDAY_START = "13:00";

export interface EmployeeCalendar {
  saatDilimi: string;
  mesaiBaslangic: string | null;
  mesaiBitis: string | null;
  /** ISO günleri: 1 = Pazartesi … 7 = Pazar. */
  calismaGunleri: readonly number[];
}

export interface HolidayInput {
  kapsam: "TAM" | "OGLEDEN_SONRA";
  baslangicSaati: string | null;
}

export interface LeaveInput {
  aralik: Interval;
  birim: "GUN" | "YARIM_GUN" | "SAAT";
  /** Sağlık raporu (özel nitelikli kişisel veri). */
  ozelNitelikli: boolean;
}

export interface DayCalendar {
  gunDurumu: DayStatus;
  /** Mesai saatleri (çalışma günü değilse null). */
  mesai: Interval | null;
  /** Çalışma beklenmeyen aralıklar: tatil, izin, rapor. Tam gün tatil/izinde bütün pencere. */
  calisilmayan: Interval[];
  beklenenMs: number;
}

/**
 * Gün durumu önceliği (birden çok durum denk gelirse üstteki esas alınır):
 * RAPORLU > TATIL > IZIN > YARIM_GUN_TATIL > YARIM_GUN_IZIN > SAATLIK_IZIN > SAHA > HAFTA_TATILI > NORMAL.
 *
 * İzin yalnızca çalışma gününde izin günüdür: izin aralığındaki hafta tatili HAFTA_TATILI, resmi tatil
 * TATIL kalır (bakiyeden düşülen gün sayısıyla aynı: holidays.ts workdayShares). Arifedeki tam gün izin
 * IZIN görünür ama yarım gün sayılır (bordro ve izin raporu). Sağlık raporu da yalnızca çalışma gününde
 * RAPORLU'dur: raporlu gün yetkisi olmayana IZIN gösterilir; rapordaki hafta sonu olağan izindekinden farklı
 * görünseydi rapor anlaşılırdı. Bordronun raporlu gün sayısı yine takvim günüyledir (routes/reports.ts).
 */
export function dayCalendar(
  isGunu: string,
  window: Interval,
  emp: EmployeeCalendar,
  holidays: readonly HolidayInput[],
  leaves: readonly LeaveInput[],
  fieldDays: readonly Interval[],
): DayCalendar {
  const tz = emp.saatDilimi;
  const calismaGunu = emp.calismaGunleri.includes(isoWeekday(isGunu));
  const mesai =
    calismaGunu && emp.mesaiBaslangic && emp.mesaiBitis
      ? localRange(isGunu, emp.mesaiBaslangic, emp.mesaiBitis, tz)
      : null;

  const holidayRanges = holidays.map((h) =>
    h.kapsam === "TAM"
      ? window
      : { baslangic: zonedToUtc(isGunu, h.baslangicSaati ?? HALF_DAY_HOLIDAY_START, tz), bitis: window.bitis },
  );
  const dayLeaves = leaves.filter((l) => clip([l.aralik], window).length > 0);
  const fullDayLeave = calismaGunu && dayLeaves.some((l) => l.birim === "GUN");
  const leaveRanges = dayLeaves.map((l) => (l.birim === "GUN" || l.ozelNitelikli ? window : l.aralik));

  const calisilmayan = union(clip([...holidayRanges, ...leaveRanges], window));
  const beklenenMs = mesai ? totalMs(subtract(mesai, calisilmayan)) : 0;

  let gunDurumu: DayStatus;
  if (calismaGunu && dayLeaves.some((l) => l.ozelNitelikli)) gunDurumu = "RAPORLU";
  else if (holidays.some((h) => h.kapsam === "TAM")) gunDurumu = "TATIL";
  else if (fullDayLeave) gunDurumu = "IZIN";
  else if (holidays.length > 0) gunDurumu = "YARIM_GUN_TATIL";
  else if (calismaGunu && dayLeaves.some((l) => l.birim === "YARIM_GUN")) gunDurumu = "YARIM_GUN_IZIN";
  else if (calismaGunu && dayLeaves.some((l) => l.birim === "SAAT")) gunDurumu = "SAATLIK_IZIN";
  else if (clip(fieldDays, window).length > 0) gunDurumu = "SAHA";
  else if (!calismaGunu) gunDurumu = "HAFTA_TATILI";
  else gunDurumu = "NORMAL";

  // Çalışma günü değilse bütün gün "çalışma beklenmeyen" sayılır (hafta tatilinde çalışma ayrı hesaplanır).
  return { gunDurumu, mesai, calisilmayan: calismaGunu ? calisilmayan : [window], beklenenMs };
}
