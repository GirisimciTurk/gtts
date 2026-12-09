/**
 * Toplu personel aktarımı: Excel'den kopyalanan (sekmeyle ayrılmış) ya da CSV olarak kaydedilen
 * tabloyu işe alma satırlarına çevirir. Birim adla ya da CRM birim koduyla, ofis kodla ya da adla verilir.
 */
import type { ManagedOffice, ManagedUnit } from "@gtts/api";
import { sehirBul } from "./sehirler.ts";

export interface ImportRow {
  /** Dosyadaki satır numarası (başlık 1. satır). */
  satir: number;
  ham: Record<string, string>;
  kisi: Record<string, unknown> | null;
  hata: string | null;
}

/** Sütun başlıkları (küçük harf, Türkçe karakterli ve karaktersiz yazımlar). */
const SUTUN: Record<string, string> = {
  "ad soyad": "ad_soyad",
  "ad_soyad": "ad_soyad",
  "adı soyadı": "ad_soyad",
  "e-posta": "eposta",
  "eposta": "eposta",
  "e-mail": "eposta",
  "email": "eposta",
  "birim": "birim",
  "departman": "birim",
  "ekip": "birim",
  "ofis": "ofis",
  "mesai başlangıç": "mesai_baslangic",
  "mesai baslangic": "mesai_baslangic",
  "giriş saati": "mesai_baslangic",
  "mesai bitiş": "mesai_bitis",
  "mesai bitis": "mesai_bitis",
  "çıkış saati": "mesai_bitis",
  "çalışma günleri": "calisma_gunleri",
  "calisma gunleri": "calisma_gunleri",
  "işe giriş": "ise_giris",
  "ise giris": "ise_giris",
  "işe giriş tarihi": "ise_giris",
  "günlük mola (dk)": "gunluk_mola_dk",
  "günlük mola": "gunluk_mola_dk",
  "gunluk mola": "gunluk_mola_dk",
  "çalışma türü": "calisma_turu",
  "calisma turu": "calisma_turu",
  "tür": "calisma_turu",
  "şehir": "sehir",
  "sehir": "sehir",
};

/**
 * "Serbest", "serbest uzman", "freelancer" → SERBEST; "Pazarlamacı", "marketer" → PAZARLAMACI; "Tam zamanlı", "tam"
 * ya da boş → TAM_ZAMANLI.
 */
function parseTur(v: string): "TAM_ZAMANLI" | "SERBEST" | "PAZARLAMACI" | null {
  const t = norm(v).replace(/ı/g, "i");
  if (t === "" || /^tam( zamanli)?$/.test(t)) return "TAM_ZAMANLI";
  if (/^(serbest( uzman)?|freelancer?)$/.test(t)) return "SERBEST";
  if (/^(pazarlamaci|marketer)$/.test(t)) return "PAZARLAMACI";
  return null;
}

export const SABLON_BASLIK = ["Ad Soyad", "E-posta", "Birim", "Ofis", "Mesai başlangıç", "Mesai bitiş", "Çalışma günleri", "İşe giriş", "Günlük mola (dk)", "Çalışma türü", "Şehir"];

/** Excel'in Türkçe sürümünde açılabilen örnek CSV (UTF-8 BOM, `;`). */
export function sablonCsv(birim: string, ofis: string): string {
  const satirlar = [
    SABLON_BASLIK,
    ["Ayşe Yılmaz", "ayse.yilmaz@sirket.com.tr", birim, ofis, "09:00", "18:00", "Pzt-Cum", "", "", "Tam zamanlı", "İstanbul"],
    ["John Smith", "john.smith@sirket.com.tr", birim, "", "", "", "", "", "", "Serbest", "Boston"],
  ];
  return "﻿" + satirlar.map((s) => s.join(";")).join("\r\n") + "\r\n";
}

/** Ayırıcıyı ilk satırdan seçer: sekme (Excel'den yapıştırma), `;` (Türkçe Excel CSV) ya da `,`. */
function ayirici(ilk: string): string {
  if (ilk.includes("\t")) return "\t";
  return (ilk.match(/;/g)?.length ?? 0) >= (ilk.match(/,/g)?.length ?? 0) ? ";" : ",";
}

/** Tırnaklı alanları (içinde ayırıcı, satır sonu ya da "" olan) destekleyen küçük CSV ayrıştırıcı. */
export function parseTable(metin: string): string[][] {
  const t = metin.replace(/^﻿/, "");
  const sep = ayirici(t.split(/\r?\n/, 1)[0] ?? "");
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let q = false;
  for (let i = 0; i < t.length; i++) {
    const c = t[i]!;
    if (q) {
      if (c === '"' && t[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (c === '"') q = false;
      else cell += c;
    } else if (c === '"' && cell === "") q = true;
    else if (c === sep) {
      row.push(cell);
      cell = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && t[i + 1] === "\n") i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else cell += c;
  }
  if (cell !== "" || row.length) {
    row.push(cell);
    rows.push(row);
  }
  return rows.filter((r) => r.some((c) => c.trim() !== ""));
}

/**
 * Gün adları: önce tam adlar (ilk üç harfe bakmak "Pazartesi"yi Pazar, "Cumartesi"yi Cuma yapardı),
 * sonra kısaltmalar. Türkçe karakterli ve karaktersiz yazımlar.
 */
const GUN_ADI: Record<string, number> = {
  pazartesi: 1, salı: 2, sali: 2, çarşamba: 3, carsamba: 3, perşembe: 4, persembe: 4, cuma: 5, cumartesi: 6, pazar: 7,
  pzt: 1, pts: 1, pt: 1, sal: 2, çar: 3, car: 3, çrş: 3, crs: 3, per: 4, prş: 4, prs: 4, cum: 5, cmt: 6, cts: 6, ct: 6, paz: 7, pz: 7,
};

/** "Pzt-Cum", "Pazartesi - Cuma", "Pzt, Çar, Cum", "1-5", "1,2,3", "hafta içi", "her gün" → [1..7] (1 = Pazartesi). */
export function parseGunler(v: string): number[] | null {
  const metin = v
    .toLocaleLowerCase("tr")
    .trim()
    .replace(/\.(?=\s|$|[-–—,;])/g, "")
    .replace(/\s*[-–—]\s*/g, "-");
  if (/^hafta ?içi$|^hafta ?ici$/.test(metin)) return [1, 2, 3, 4, 5];
  if (/^her ?gün$|^her ?gun$/.test(metin)) return [1, 2, 3, 4, 5, 6, 7];
  const gun = (p: string) => (/^[1-7]$/.test(p) ? Number(p) : GUN_ADI[p]);
  const out = new Set<number>();
  for (const p of metin.split(/[,;\s/]+/).filter(Boolean)) {
    const [a, b, fazla] = p.split("-");
    const x = gun(a ?? "");
    if (!x || fazla !== undefined) return null;
    if (b === undefined) out.add(x);
    else {
      const y = gun(b);
      if (!y || y < x) return null;
      for (let d = x; d <= y; d++) out.add(d);
    }
  }
  return out.size ? [...out].sort((a, b) => a - b) : null;
}

/** "2026-12-01" ya da "01.12.2026" → "2026-12-01". */
function parseTarih(v: string): string | null {
  if (/^\d{4}-\d{2}-\d{2}$/.test(v)) return v;
  const m = /^(\d{1,2})[./](\d{1,2})[./](\d{4})$/.exec(v);
  return m ? `${m[3]}-${m[2]!.padStart(2, "0")}-${m[1]!.padStart(2, "0")}` : null;
}

function parseSaat(v: string): string | null {
  const m = /^(\d{1,2})[:.](\d{2})$/.exec(v);
  if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) return null;
  return `${m[1]!.padStart(2, "0")}:${m[2]}`;
}

const norm = (s: string) => s.trim().toLocaleLowerCase("tr").replace(/\s+/g, " ");
/**
 * Birim ve ofis eşleştirmesi için: Türkçe harfler katlanır. "IST" Türkçe küçük harfle "ıst" olur; "ist",
 * "Yazilim" ve "YAZILIM" da kendi kayıtlarını bulsun.
 */
const katla = (s: string) =>
  norm(s)
    .replace(/ı/g, "i")
    .replace(/ş/g, "s")
    .replace(/ç/g, "c")
    .replace(/ğ/g, "g")
    .replace(/ö/g, "o")
    .replace(/ü/g, "u");

export function toRows(tablo: string[][], units: ManagedUnit[], offices: ManagedOffice[]): { satirlar: ImportRow[]; eksik: string[] } {
  const [baslik, ...veri] = tablo;
  if (!baslik) return { satirlar: [], eksik: ["Ad Soyad", "E-posta", "Birim"] };
  const alanlar = baslik.map((b) => SUTUN[norm(b)] ?? null);
  const eksik = (
    [
      ["ad_soyad", "Ad Soyad"],
      ["eposta", "E-posta"],
      ["birim", "Birim"],
    ] as const
  )
    .filter(([a]) => !alanlar.includes(a))
    .map(([, ad]) => ad);
  const birimAd = new Map<string, ManagedUnit[]>();
  for (const u of units) birimAd.set(katla(u.ad), [...(birimAd.get(katla(u.ad)) ?? []), u]);
  const satirlar = veri.map((hucreler, i): ImportRow => {
    const ham: Record<string, string> = {};
    alanlar.forEach((a, j) => {
      if (a) ham[a] = (hucreler[j] ?? "").trim();
    });
    const hata = (h: string): ImportRow => ({ satir: i + 2, ham, kisi: null, hata: h });
    if (!ham.ad_soyad) return hata("Ad soyad boş");
    if (!ham.eposta || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(ham.eposta)) return hata("E-posta geçersiz");
    const b = ham.birim ?? "";
    const adla = birimAd.get(katla(b)) ?? [];
    const unit = units.find((u) => u.crm_birim_id && u.crm_birim_id === b) ?? (adla.length === 1 ? adla[0] : undefined);
    if (!unit) return hata(adla.length > 1 ? `"${b}" adında birden çok birim var; CRM birim kodunu yazın` : `Birim bulunamadı: ${b || "(boş)"}`);
    const kisi: Record<string, unknown> = { ad_soyad: ham.ad_soyad, eposta: ham.eposta, birim_id: unit.id };
    if (ham.ofis) {
      const o = offices.find((x) => katla(x.kod) === katla(ham.ofis!) || katla(x.ad) === katla(ham.ofis!));
      if (!o) return hata(`Ofis bulunamadı: ${ham.ofis}`);
      kisi.ofis_kodu = o.kod;
    }
    for (const a of ["mesai_baslangic", "mesai_bitis"] as const) {
      if (ham[a]) {
        const s = parseSaat(ham[a]!);
        if (!s) return hata(`Saat geçersiz: ${ham[a]} (ör. 09:00)`);
        kisi[a] = s;
      }
    }
    if (ham.calisma_gunleri) {
      const g = parseGunler(ham.calisma_gunleri);
      if (!g) return hata(`Çalışma günleri anlaşılmadı: ${ham.calisma_gunleri} (ör. Pzt-Cum)`);
      kisi.calisma_gunleri = g;
    }
    if (ham.ise_giris) {
      const t = parseTarih(ham.ise_giris);
      if (!t) return hata(`Tarih geçersiz: ${ham.ise_giris} (ör. 01.12.2026)`);
      kisi.ise_giris = t;
    }
    if (ham.gunluk_mola_dk) {
      const n = Number(ham.gunluk_mola_dk);
      if (!Number.isInteger(n) || n < 0 || n > 480) return hata(`Günlük mola 0–480 dakika olmalı: ${ham.gunluk_mola_dk}`);
      kisi.gunluk_mola_dk = n;
    }
    const tur = parseTur(ham.calisma_turu ?? "");
    if (!tur) return hata(`Çalışma türü anlaşılmadı: ${ham.calisma_turu} (Tam zamanlı, Serbest ya da Pazarlamacı)`);
    if (tur !== "TAM_ZAMANLI") {
      if (ham.mesai_baslangic || ham.mesai_bitis || ham.gunluk_mola_dk) {
        return hata(tur === "SERBEST" ? "Serbest uzmana mesai ve mola yazılmaz" : "Pazarlamacıya mesai ve mola yazılmaz");
      }
      Object.assign(kisi, { calisma_turu: tur, mesai_baslangic: null, mesai_bitis: null });
    }
    if (ham.sehir) {
      if (ham.sehir.length > 60) return hata("Şehir en fazla 60 karakter olabilir");
      const yer = sehirBul(ham.sehir);
      Object.assign(kisi, yer ? { sehir: yer.ad, saat_dilimi: yer.saat_dilimi, ulke: yer.ulke } : { sehir: ham.sehir });
    }
    return { satir: i + 2, ham, kisi, hata: null };
  });
  return { satirlar, eksik };
}
