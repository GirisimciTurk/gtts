import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { cevirHata, dilBasligi, EN } from "../src/i18n.js";

// Kaynaktaki hata metinleri: HttpError/CsrError argümanlarındaki ve `hata: "…"` alanlarındaki dizgiler
// (şablon değişkenleri {x} olur). Büyük harfli kodlar (RAPOR gibi) karşılaştırma değeridir, metin değil.
function kaynakMetinleri(): string[] {
  const kok = path.resolve(import.meta.dirname, "../src");
  const dosyalar = (d: string): string[] =>
    fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? dosyalar(path.join(d, e.name)) : e.name.endsWith(".ts") ? [path.join(d, e.name)] : []));
  const out = new Set<string>();
  for (const f of dosyalar(kok)) {
    if (f.endsWith("i18n.ts")) continue;
    const s = fs.readFileSync(f, "utf8");
    for (const m of s.matchAll(/(?:HttpError|CsrError)\(\s*(?:\d+,\s*)?([\s\S]*?)\)\s*;/g)) {
      for (const q of m[1]!.matchAll(/"((?:[^"\\]|\\.)*)"|`([^`]*)`/g)) out.add((q[1] ?? q[2]!).replace(/\$\{[^}]+\}/g, "{x}"));
    }
    for (const m of s.matchAll(/hata: "((?:[^"\\]|\\.)*)"/g)) out.add(m[1]!);
  }
  return [...out].filter((x) => !/^[A-Z_]+$/.test(x));
}

describe("hata çevirisi", () => {
  it("kaynaktaki her hata metninin İngilizcesi var", () => {
    const anahtarlar = new Set(Object.keys(EN).map((k) => k.replace(/\{\w+\}/g, "{x}")));
    const metinler = kaynakMetinleri();
    expect(metinler.length).toBeGreaterThan(100);
    expect(metinler.filter((m) => !anahtarlar.has(m))).toEqual([]);
  });

  it("değişkenler korunur; bilinmeyen metin ve Türkçe olduğu gibi kalır", () => {
    expect(cevirHata("Toplantı en fazla 90 gün sonrasına planlanır", "en")).toBe("A meeting can be planned at most 90 days ahead");
    expect(cevirHata('2026-05-01: "Emek ve Dayanışma Günü" iki kez yazılmış', "en")).toBe('2026-05-01: "Emek ve Dayanışma Günü" is listed twice');
    expect(cevirHata("2027-01-01: tarih 2026 yılında olmalı", "en")).toBe("2027-01-01: the date must be in 2026");
    expect(cevirHata("Sözlükte yok", "en")).toBe("Sözlükte yok");
    expect(cevirHata("Toplantı bulunamadı", "tr")).toBe("Toplantı bulunamadı");
  });

  it("Accept-Language", () => {
    expect(dilBasligi("en-GB,en;q=0.8")).toBe("en");
    expect(dilBasligi("tr-TR,tr;q=0.9,en;q=0.8")).toBe("tr");
    expect(dilBasligi("de-DE")).toBe("en");
    expect(dilBasligi("*")).toBe("tr");
    expect(dilBasligi(undefined)).toBe("tr");
  });
});
