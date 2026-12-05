/**
 * Ekranlar arası gezinme (#/ekran?ad=değer) ve menü rozetlerinin yenilenmesi. Bildirimden açılan ekran,
 * ilgili günü adres çubuğundaki parametreden okur.
 */
import { bugun } from "./format";

/** Adres çubuğundaki ekran ve parametreler: "#/istisnalar?tarih=2026-12-04" → ["istisnalar", {tarih}]. */
export function hashParcalari(): [string, URLSearchParams] {
  const h = window.location.hash.replace(/^#\/?/, "");
  const i = h.indexOf("?");
  return i < 0 ? [h, new URLSearchParams()] : [h.slice(0, i), new URLSearchParams(h.slice(i + 1))];
}

/** Ekranın açılış parametresi (bildirimden gelinince); yoksa null. */
export function hashParam(ad: string): string | null {
  return hashParcalari()[1].get(ad);
}

/** Bildirimden ya da başka bir ekrandan gelinen gün (#/ekran?tarih=…); yoksa bugün. */
export function acilisGunu(): string {
  const t = hashParam("tarih");
  return t && /^\d{4}-\d{2}-\d{2}$/.test(t) && t <= bugun() ? t : bugun();
}

/** Bir ekrana geçer; parametreler adres çubuğuna yazılır. */
export function git(ekran: string, params: Record<string, string> = {}): void {
  const q = new URLSearchParams(params).toString();
  window.location.hash = `/${ekran}${q ? `?${q}` : ""}`;
}

const ROZET_OLAYI = "gtts:rozet";

/** Okunmamış bildirim ya da karar bekleyen talep sayısı değişti: menü rozetleri hemen yenilensin. */
export function rozetleriYenile(): void {
  window.dispatchEvent(new Event(ROZET_OLAYI));
}

export function rozetDinle(fn: () => void): () => void {
  window.addEventListener(ROZET_OLAYI, fn);
  return () => window.removeEventListener(ROZET_OLAYI, fn);
}
