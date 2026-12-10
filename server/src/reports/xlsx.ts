/**
 * En küçük XLSX yazıcısı (Office Open XML, SpreadsheetML): bağımlılıksız, Node'un zlib'iyle
 * (deflate + crc32) ZIP paketi kurar. Metinler satır içi (inlineStr) yazılır; ilk satır kalın başlık
 * ve dondurulmuş, sayılar biçimli hücrelerdir (Excel kullanıcının bölge ayarıyla gösterir).
 */
import { crc32, deflateRawSync } from "node:zlib";

/** Sayı hücresinin biçimi: tam sayı, bir ondalık (gün), iki ondalık (saat). */
export type SayiBicimi = "tam" | "bir" | "iki";
export type Hucre = string | number | null;

export interface Sayfa {
  ad: string;
  basliklar: string[];
  /** Her sütunun sayı biçimi; metin sütunu için null. */
  bicimler: (SayiBicimi | null)[];
  satirlar: Hucre[][];
  /** Başlık satırının üstünde kalın yazılan satırlar (ör. kişinin adı, tarih aralığı); bir boş satırla ayrılır. */
  ust?: string[];
}

const STIL: Record<SayiBicimi, number> = { tam: 2, bir: 3, iki: 4 };

const xml = (s: string) =>
  s
    // XML 1.0'da izin verilmeyen denetim karakterleri atılır.
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

function sutun(i: number): string {
  let s = "";
  for (let n = i + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
}

/** Sayfa adı: Excel kuralları (en fazla 31 karakter, []:*?/\ yok). */
const sayfaAdi = (ad: string) => ad.replace(/[[\]:*?/\\]/g, " ").slice(0, 31) || "Sayfa";

function sayfaXml(s: Sayfa): string {
  const hucre = (v: Hucre, r: number, c: number, stil: number | null) => {
    const ref = `${sutun(c)}${r}`;
    if (v === null || v === "") return "";
    if (typeof v === "number") return `<c r="${ref}"${stil ? ` s="${stil}"` : ""}><v>${Number.isFinite(v) ? v : 0}</v></c>`;
    return `<c r="${ref}" t="inlineStr"${stil ? ` s="${stil}"` : ""}><is><t xml:space="preserve">${xml(v)}</t></is></c>`;
  };
  const satir = (cells: Hucre[], r: number, baslik: boolean) =>
    `<row r="${r}">${cells.map((v, c) => hucre(v, r, c, baslik ? 1 : s.bicimler[c] ? STIL[s.bicimler[c]!] : null)).join("")}</row>`;
  // Üst satırlar varsa başlık onların altında, bir boş satır sonra; dondurma başlığın altından.
  const ust = s.ust ?? [];
  const bas = ust.length ? ust.length + 2 : 1;
  // Sütun genişliği: en uzun değere göre (8–40 karakter).
  const genislik = s.basliklar.map((b, c) => {
    const uzun = Math.max(b.length, ...s.satirlar.map((r) => String(r[c] ?? "").length));
    return Math.min(40, Math.max(8, uzun + 2));
  });
  return (
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n` +
    `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
    `<sheetViews><sheetView workbookViewId="0"><pane ySplit="${bas}" topLeftCell="A${bas + 1}" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>` +
    `<cols>${genislik.map((w, c) => `<col min="${c + 1}" max="${c + 1}" width="${w}" customWidth="1"/>`).join("")}</cols>` +
    `<sheetData>${ust.map((u, i) => satir([u], i + 1, true)).join("")}${satir(s.basliklar, bas, true)}${s.satirlar.map((r, i) => satir(r, bas + i + 1, false)).join("")}</sheetData>` +
    `</worksheet>`
  );
}

const STILLER =
  `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n` +
  `<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
  `<numFmts count="2"><numFmt numFmtId="164" formatCode="0.0"/><numFmt numFmtId="165" formatCode="0.00"/></numFmts>` +
  `<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts>` +
  `<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>` +
  `<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>` +
  `<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>` +
  `<cellXfs count="5">` +
  `<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>` +
  `<xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/>` +
  `<xf numFmtId="1" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>` +
  `<xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>` +
  `<xf numFmtId="165" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>` +
  `</cellXfs>` +
  `<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>` +
  `</styleSheet>`;

export function xlsx(sayfalar: Sayfa[]): Buffer {
  const n = sayfalar.length;
  const idx = Array.from({ length: n }, (_, i) => i + 1);
  const dosyalar: [string, string][] = [
    [
      "[Content_Types].xml",
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
        `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
        `<Default Extension="xml" ContentType="application/xml"/>` +
        `<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>` +
        `<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>` +
        idx.map((i) => `<Override PartName="/xl/worksheets/sheet${i}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join("") +
        `</Types>`,
    ],
    [
      "_rels/.rels",
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
        `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>` +
        `</Relationships>`,
    ],
    [
      "xl/workbook.xml",
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">` +
        `<sheets>${sayfalar.map((s, i) => `<sheet name="${xml(sayfaAdi(s.ad))}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join("")}</sheets>` +
        `</workbook>`,
    ],
    [
      "xl/_rels/workbook.xml.rels",
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
        idx.map((i) => `<Relationship Id="rId${i}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i}.xml"/>`).join("") +
        `<Relationship Id="rId${n + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>` +
        `</Relationships>`,
    ],
    ["xl/styles.xml", STILLER],
    ...sayfalar.map((s, i): [string, string] => [`xl/worksheets/sheet${i + 1}.xml`, sayfaXml(s)]),
  ];
  return zip(dosyalar.map(([ad, icerik]) => [ad, Buffer.from(icerik, "utf8")]));
}

/** ZIP paketi (deflate). Tarih verilmezse sabit (1980-01-01): aynı girdi aynı baytları verir. */
export function zip(dosyalar: [string, Buffer][], tarih?: { yil: number; ay: number; gun: number; saat: number; dakika: number }): Buffer {
  // DOS tarihi ve saati: verilmezse 1980-01-01 00:00 (Excel paketinin içi her seferinde aynı baytlar olsun diye).
  const dosTarih = tarih ? ((Math.max(tarih.yil, 1980) - 1980) << 9) | (tarih.ay << 5) | tarih.gun : 0x21;
  const dosSaat = tarih ? (tarih.saat << 11) | (tarih.dakika << 5) : 0;
  const yerel: Buffer[] = [];
  const merkez: Buffer[] = [];
  let konum = 0;
  for (const [ad, veri] of dosyalar) {
    const adB = Buffer.from(ad, "utf8");
    const sikisik = deflateRawSync(veri);
    const crc = crc32(veri);
    const ortak = (b: Buffer, o: number) => {
      b.writeUInt16LE(20, o); // gereken sürüm
      b.writeUInt16LE(0x0800, o + 2); // UTF-8 adlar
      b.writeUInt16LE(8, o + 4); // deflate
      b.writeUInt16LE(dosSaat, o + 6);
      b.writeUInt16LE(dosTarih, o + 8);
      b.writeUInt32LE(crc, o + 10);
      b.writeUInt32LE(sikisik.length, o + 14);
      b.writeUInt32LE(veri.length, o + 18);
      b.writeUInt16LE(adB.length, o + 22);
      b.writeUInt16LE(0, o + 24); // ek alan
    };
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    ortak(lh, 4);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    // Oluşturan: Unix (3), sürüm 2.0. MS-DOS (0) yazılırsa Info-ZIP unzip UTF-8 adları eski DOS kod sayfasıyla
    // okuyup bozar; Unix'te dış öznitelik dosya kipidir (normal dosya, 0644).
    ch.writeUInt16LE((3 << 8) | 20, 4);
    ortak(ch, 6);
    // 32: yorum uzunluğu, 34: disk, 36: iç öznitelik
    ch.writeUInt32LE(0o100644 << 16 >>> 0, 38);
    ch.writeUInt32LE(konum, 42);
    yerel.push(lh, adB, sikisik);
    merkez.push(ch, adB);
    konum += lh.length + adB.length + sikisik.length;
  }
  const merkezB = Buffer.concat(merkez);
  const son = Buffer.alloc(22);
  son.writeUInt32LE(0x06054b50, 0);
  son.writeUInt16LE(dosyalar.length, 8);
  son.writeUInt16LE(dosyalar.length, 10);
  son.writeUInt32LE(merkezB.length, 12);
  son.writeUInt32LE(konum, 16);
  return Buffer.concat([...yerel, merkezB, son]);
}
