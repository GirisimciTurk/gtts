import type { DayStatus, TimeCategory } from "@gtts/api";

/** 27240 → "7 sa 34 dk"; 0 → "0 dk". */
export function sure(sn: number | null | undefined): string {
  if (sn === null || sn === undefined) return "—";
  const dk = Math.round(sn / 60);
  const sa = Math.floor(dk / 60);
  const kalan = dk % 60;
  if (sa === 0) return `${kalan} dk`;
  return kalan === 0 ? `${sa} sa` : `${sa} sa ${kalan} dk`;
}

/** Kısa süre biçimi (eksen, dar alan): "7,5 sa". */
export function saatKisa(sn: number): string {
  return `${(sn / 3600).toLocaleString("tr-TR", { maximumFractionDigits: 1 })} sa`;
}

/**
 * Saatler ve günler şirketin saat diliminde gösterilir (tarayıcının saat dilimi farklı olsa da: yurt
 * dışındaki yönetici İstanbul ekibinin gününe bakar). İş günü 05:00'te başlar (sunucuyla aynı).
 */
export const SAAT_DILIMI = "Europe/Istanbul";
const IS_GUNU_BASI_SA = 5;

export function saat(ts: string | null | undefined): string {
  if (!ts) return "—";
  return new Date(ts).toLocaleTimeString("tr-TR", { hour: "2-digit", minute: "2-digit", timeZone: SAAT_DILIMI });
}

/** Takvim günü (YYYY-MM-DD) biçimleri: saat diliminden bağımsız, UTC öğlen üzerinden. */
const gunBicimi = (tarih: string, o: Intl.DateTimeFormatOptions) =>
  tarih ? new Date(`${tarih}T12:00:00Z`).toLocaleDateString("tr-TR", { ...o, timeZone: "UTC" }) : "—";

export function tarihUzun(tarih: string): string {
  return gunBicimi(tarih, { weekday: "long", day: "numeric", month: "long" });
}

/** "5 Ara Cum"; boş tarih → "—". */
export function tarihKisa(tarih: string): string {
  return gunBicimi(tarih, { day: "numeric", month: "short", weekday: "short" });
}

/** "5 Ara 2026" */
export const tarihYilli = (tarih: string) => gunBicimi(tarih, { day: "numeric", month: "short", year: "numeric" });

export function gunAdi(tarih: string): string {
  return gunBicimi(tarih, { weekday: "short" });
}

export function zamanDamgasi(ts: string | null | undefined): string {
  if (!ts) return "—";
  return new Date(ts).toLocaleString("tr-TR", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", timeZone: SAAT_DILIMI });
}

/** Anın şirket saat dilimindeki takvim günü (YYYY-MM-DD). */
export function yerelTarih(ts: string | number | Date): string {
  return new Date(ts).toLocaleDateString("sv-SE", { timeZone: SAAT_DILIMI });
}

/** Anın şirket saat dilimindeki saati ("HH:MM"). */
export function yerelSaat(ts: string | number | Date): string {
  return new Date(ts).toLocaleTimeString("sv-SE", { hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone: SAAT_DILIMI });
}

/** Saat diliminin verilen andaki UTC farkı (dakika). */
function farkDk(an: number): number {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", { timeZone: SAAT_DILIMI, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })
      .formatToParts(new Date(an))
      .map((x) => [x.type, x.value]),
  ) as Record<string, string>;
  return Math.round((Date.UTC(+p.year!, +p.month! - 1, +p.day!, +p.hour!, +p.minute!) - an) / 60_000);
}

/** Şirket saatiyle gün ve saat ("2026-12-05", "09:30") → ISO an (sunucuya gönderilir). */
export function yerelAn(tarih: string, hhmm: string): string {
  const utc = Date.parse(`${tarih}T${hhmm}:00Z`);
  return new Date(utc - farkDk(utc - farkDk(utc) * 60_000) * 60_000).toISOString();
}

export function goreli(ts: string): string {
  const fark = (Date.now() - new Date(ts).getTime()) / 1000;
  if (fark < 60) return "az önce";
  if (fark < 3600) return `${Math.floor(fark / 60)} dk önce`;
  if (fark < 86400) return `${Math.floor(fark / 3600)} sa önce`;
  return zamanDamgasi(ts);
}

export function oran(v: number | null | undefined): string {
  if (v === null || v === undefined) return "—";
  return `%${Math.round(v * 100)}`;
}

/** Bugünkü iş günü (YYYY-MM-DD): şirket saatiyle 05:00'ten önce dünün iş günü sürer (sunucuyla aynı). */
export function bugun(): string {
  return yerelTarih(Date.now() - IS_GUNU_BASI_SA * 3_600_000);
}

export function gunEkle(tarih: string, n: number): string {
  const [y, m, d] = tarih.split("-").map(Number);
  return new Date(Date.UTC(y!, m! - 1, d! + n)).toISOString().slice(0, 10);
}

export function basHarfler(ad: string): string {
  return ad
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((p) => p[0]!.toLocaleUpperCase("tr-TR"))
    .join("");
}

export const GUN_DURUMU: Record<DayStatus, string> = {
  RAPORLU: "Raporlu",
  TATIL: "Tatil",
  IZIN: "İzinli",
  YARIM_GUN_TATIL: "Yarım gün tatil",
  YARIM_GUN_IZIN: "Yarım gün izin",
  SAATLIK_IZIN: "Saatlik izin",
  SAHA: "Saha",
  HAFTA_TATILI: "Hafta tatili",
  NORMAL: "Normal",
};

/** Kategoriler sabit sırada; renk sırası da budur (index.css → --cat-*). */
export const KATEGORILER: { id: TimeCategory; ad: string; renk: string }[] = [
  { id: "GOREV", ad: "Görev", renk: "var(--cat-gorev)" },
  { id: "TOPLANTI", ad: "Toplantı", renk: "var(--cat-toplanti)" },
  { id: "GOREVSIZ", ad: "Görevsiz aktif", renk: "var(--cat-gorevsiz)" },
  { id: "MOLA", ad: "Mola", renk: "var(--cat-mola)" },
  { id: "SAHA", ad: "Saha", renk: "var(--cat-saha)" },
  { id: "DIGER", ad: "Diğer", renk: "var(--cat-diger)" },
  { id: "ACIKLANMAMIS", ad: "Açıklanmamış", renk: "var(--cat-aciklanmamis)" },
];
