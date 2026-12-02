/** CSV yazıcısı: Excel'in açabileceği biçim (UTF-8 BOM, `;` ayırıcı, CRLF); sayılar bölge biçimiyle. */
import type { Hucre, Sayfa } from "./xlsx.js";

function hucre(v: string | number | null): string {
  const s = v === null ? "" : String(v);
  return /[;"\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function csv(sayfa: Sayfa, bolge: string): string {
  const fmt = {
    tam: new Intl.NumberFormat(bolge, { maximumFractionDigits: 0, useGrouping: false }),
    bir: new Intl.NumberFormat(bolge, { maximumFractionDigits: 1, useGrouping: false }),
    iki: new Intl.NumberFormat(bolge, { minimumFractionDigits: 2, maximumFractionDigits: 2, useGrouping: false }),
  };
  const satir = (r: Hucre[]) => r.map((v, c) => hucre(typeof v === "number" ? fmt[sayfa.bicimler[c] ?? "iki"].format(v) : v)).join(";");
  return "\uFEFF" + [sayfa.basliklar.map(hucre).join(";"), ...sayfa.satirlar.map(satir)].join("\r\n") + "\r\n";
}
