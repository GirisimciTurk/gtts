/** CSV yazıcısı: Excel'in açabileceği biçim (UTF-8 BOM, `;` ayırıcı, CRLF); sayılar bölge biçimiyle. */
import type { Hucre, Sayfa } from "./xlsx.js";

/**
 * Metin hücresi `=`, `+`, `-`, `@` ya da sekmeyle başlıyorsa başına `'` konur: Excel onu formül olarak çalıştırmasın
 * (kart başlığı gibi çalışanın yazdığı metinler dışa aktarımlara girer). Biçimlenmiş sayılar (eksi işaretli) dokunulmaz.
 */
function hucre(v: string | number | null, sayi = false): string {
  let s = v === null ? "" : String(v);
  if (!sayi && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[;"\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function csv(sayfa: Sayfa, bolge: string): string {
  const fmt = {
    tam: new Intl.NumberFormat(bolge, { maximumFractionDigits: 0, useGrouping: false }),
    bir: new Intl.NumberFormat(bolge, { maximumFractionDigits: 1, useGrouping: false }),
    iki: new Intl.NumberFormat(bolge, { minimumFractionDigits: 2, maximumFractionDigits: 2, useGrouping: false }),
  };
  const satir = (r: Hucre[]) => r.map((v, c) => (typeof v === "number" ? hucre(fmt[sayfa.bicimler[c] ?? "iki"].format(v), true) : hucre(v))).join(";");
  return "\uFEFF" + [sayfa.basliklar.map((b) => hucre(b)).join(";"), ...sayfa.satirlar.map(satir)].join("\r\n") + "\r\n";
}
