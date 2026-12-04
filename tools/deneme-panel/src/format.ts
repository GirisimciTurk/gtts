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

export function saat(ts: string | null | undefined): string {
  if (!ts) return "—";
  return new Date(ts).toLocaleTimeString("tr-TR", { hour: "2-digit", minute: "2-digit" });
}

export function tarihUzun(tarih: string): string {
  return new Date(`${tarih}T12:00:00`).toLocaleDateString("tr-TR", { weekday: "long", day: "numeric", month: "long" });
}

export function tarihKisa(tarih: string): string {
  return new Date(`${tarih}T12:00:00`).toLocaleDateString("tr-TR", { day: "numeric", month: "short", weekday: "short" });
}

export function gunAdi(tarih: string): string {
  return new Date(`${tarih}T12:00:00`).toLocaleDateString("tr-TR", { weekday: "short" });
}

export function zamanDamgasi(ts: string | null | undefined): string {
  if (!ts) return "—";
  return new Date(ts).toLocaleString("tr-TR", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });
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

/** Yerel tarih (YYYY-MM-DD). */
export function bugun(): string {
  return new Date().toLocaleDateString("sv-SE");
}

export function gunEkle(tarih: string, n: number): string {
  const d = new Date(`${tarih}T12:00:00`);
  d.setDate(d.getDate() + n);
  return d.toLocaleDateString("sv-SE");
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
