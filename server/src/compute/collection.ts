/**
 * Olay toplama penceresi. Şartname v2 → Masaüstü ajanı → Kişisel cihaz modu: ajan yalnızca mesai başlangıcından
 * 1 saat önce ile bitişinden 2 saat sonra arasında olay toplar. 9 Aralık 2026'dan beri şirket cihazında da
 * (kullanıcı kararı: mesai dışında izlenmez).
 *
 * Kararlar (1 Aralık 2026): resmi tatil, tam gün izin, raporlu gün ve hafta tatilinde pencere
 * açılmaz (o günlerde çalışan tepsiden "Güne başla" der). Personel kartında mesai saati yoksa
 * 09:00–18:00 varsayılır.
 */
import type { DayCalendar } from "./calendar.js";
import { subtract, union, type Interval } from "./intervals.js";
import { localRange } from "./tz.js";

export const PERSONAL_BEFORE_MS = 60 * 60 * 1000;
export const PERSONAL_AFTER_MS = 2 * 60 * 60 * 1000;
export const DEFAULT_WORK_HOURS = { baslangic: "09:00", bitis: "18:00" } as const;

const NO_WORK_DAYS = new Set<DayCalendar["gunDurumu"]>(["TATIL", "IZIN", "RAPORLU", "HAFTA_TATILI"]);

export function personalWindow(
  isGunu: string,
  emp: { saatDilimi: string; mesaiBaslangic: string | null; mesaiBitis: string | null },
  calendar: DayCalendar,
): Interval | null {
  if (NO_WORK_DAYS.has(calendar.gunDurumu)) return null;
  const mesai = localRange(
    isGunu,
    emp.mesaiBaslangic ?? DEFAULT_WORK_HOURS.baslangic,
    emp.mesaiBitis ?? DEFAULT_WORK_HOURS.bitis,
    emp.saatDilimi,
  );
  return {
    baslangic: new Date(mesai.baslangic.getTime() - PERSONAL_BEFORE_MS),
    bitis: new Date(mesai.bitis.getTime() + PERSONAL_AFTER_MS),
  };
}

export interface CollectionOverride {
  tur: "BASLAT" | "KAPAT";
  zaman: Date;
}

/**
 * "Güne başla" ve "Günü kapat"ı uygular: BAŞLAT anından gün sonuna kadar toplanır; KAPAT anından
 * sonra (bir sonraki BAŞLAT'a kadar) toplanmaz. Sıra önemlidir; aynı gün birden çok kez olabilir.
 */
export function applyOverrides(base: Interval | null, day: Interval, overrides: readonly CollectionOverride[]): Interval[] {
  let windows: Interval[] = base ? [base] : [];
  for (const o of [...overrides].sort((a, b) => a.zaman.getTime() - b.zaman.getTime())) {
    const rest = { baslangic: o.zaman, bitis: day.bitis };
    if (o.zaman >= day.bitis) continue;
    windows = o.tur === "BASLAT" ? union([...windows, rest]) : windows.flatMap((w) => subtract(w, [rest]));
  }
  return windows;
}
