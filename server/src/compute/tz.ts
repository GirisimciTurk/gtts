/**
 * Saat dilimi yardımcıları. Node 24'te Temporal olmadığı için Intl ile çalışır.
 * İş günü, çalışanın kendi saat dilimine göre 05:00 ile ertesi gün 05:00 arasıdır.
 */

/** İş gününün başladığı yerel saat. */
export const DAY_START_LOCAL = "05:00";

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(tz: string): Intl.DateTimeFormat {
  let f = formatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    formatters.set(tz, f);
  }
  return f;
}

export interface LocalParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

export function localParts(instant: Date, tz: string): LocalParts {
  const parts: Record<string, number> = {};
  for (const p of formatter(tz).formatToParts(instant)) {
    if (p.type !== "literal") parts[p.type] = Number(p.value);
  }
  return {
    year: parts.year!,
    month: parts.month!,
    day: parts.day!,
    hour: parts.hour!,
    minute: parts.minute!,
    second: parts.second!,
  };
}

/** Saat diliminin o andaki UTC farkı (ms). İstanbul için +3 saat. */
function offsetMs(instant: Date, tz: string): number {
  const p = localParts(instant, tz);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - Math.floor(instant.getTime() / 1000) * 1000;
}

function parseDate(date: string): [number, number, number] {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!m) throw new Error(`Geçersiz tarih: ${date}`);
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function parseTime(time: string): [number, number, number] {
  const m = /^(\d{2}):(\d{2})(?::(\d{2}))?/.exec(time);
  if (!m) throw new Error(`Geçersiz saat: ${time}`);
  return [Number(m[1]), Number(m[2]), Number(m[3] ?? 0)];
}

/**
 * Yerel tarih + saati UTC anına çevirir. Yaz saati geçişinde var olmayan bir saat
 * (ileri alınan saat) bir sonraki geçerli ana, iki kez yaşanan saat ilkine düşer.
 */
export function zonedToUtc(date: string, time: string, tz: string): Date {
  const [y, mo, d] = parseDate(date);
  const [h, mi, s] = parseTime(time);
  const guess = Date.UTC(y, mo - 1, d, h, mi, s);
  const t1 = guess - offsetMs(new Date(guess), tz);
  const t2 = guess - offsetMs(new Date(t1), tz);
  const valid = [t1, t2].filter((t) => t + offsetMs(new Date(t), tz) === guess);
  // Geçerli aday yoksa saat ileri alınmıştır: sonraki geçerli an, eski farkla hesaplanandır.
  return new Date(valid.length > 0 ? Math.min(...valid) : Math.max(t1, t2));
}

/** 'YYYY-MM-DD' tarihine gün ekler. */
export function addDays(date: string, days: number): string {
  const [y, m, d] = parseDate(date);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

/** ISO haftanın günü: 1 = Pazartesi … 7 = Pazar (PostgreSQL isodow ile aynı). */
export function isoWeekday(date: string): number {
  const [y, m, d] = parseDate(date);
  const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  return dow === 0 ? 7 : dow;
}

/** Bir anın düştüğü iş günü: yerel saat 05:00'ten önceyse önceki gün. */
export function businessDayOf(instant: Date, tz: string): string {
  const p = localParts(instant, tz);
  const date = `${p.year}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`;
  return p.hour < 5 ? addDays(date, -1) : date;
}

export interface Interval {
  baslangic: Date;
  bitis: Date;
}

/** İş gününün sınırları: [gün 05:00, ertesi gün 05:00), çalışanın yerel saatiyle. */
export function businessDayWindow(date: string, tz: string): Interval {
  return {
    baslangic: zonedToUtc(date, DAY_START_LOCAL, tz),
    bitis: zonedToUtc(addDays(date, 1), DAY_START_LOCAL, tz),
  };
}

/** Yerel saat aralığını (ör. 12:00–14:00) o günün anlarına çevirir; bitiş başlangıçtan önceyse ertesi güne taşar. */
export function localRange(date: string, from: string, to: string, tz: string): Interval {
  const baslangic = zonedToUtc(date, from, tz);
  let bitis = zonedToUtc(date, to, tz);
  if (bitis <= baslangic) bitis = zonedToUtc(addDays(date, 1), to, tz);
  return { baslangic, bitis };
}
