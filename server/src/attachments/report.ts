/**
 * Ek doğrulama raporu (PDF). Şartname v2 → Kanıt değeri nasıl korunur, 5: "Sonuç, bir uyuşmazlıkta
 * sunulabilecek bir doğrulama raporu (PDF) olarak indirilebilir: dosya adı, özet, yükleyen, yükleme
 * zamanı, erişim geçmişi." Türkçe karakterler için DejaVu Sans gömülür (yalnızca kullanılan harfler).
 */
import { readFile } from "node:fs/promises";
import fontkit from "@pdf-lib/fontkit";
import { PDFDocument, rgb, type PDFFont, type PDFPage } from "pdf-lib";

export interface VerificationReport {
  id: string;
  dosya_adi: string;
  kayit_turu: string;
  mime: string;
  boyut_bayt: number;
  sha256_kayitli: string;
  sha256_hesaplanan: string;
  eslesiyor: boolean;
  yukleyen: string;
  kaynak: string | null;
  yukleme_zamani: Date;
  cekim_zamani: Date | null;
  kilit_bitis: Date;
  durum: string;
  olusturan: string;
  olusturma_zamani: Date;
  erisimler: { kim: string; tur: string; zaman: Date }[];
}

const fontDir = new URL("../../assets/fonts/", import.meta.url);
let fonts: Promise<[Uint8Array, Uint8Array]> | null = null;
const loadFonts = () =>
  (fonts ??= Promise.all([readFile(new URL("DejaVuSans.ttf", fontDir)), readFile(new URL("DejaVuSans-Bold.ttf", fontDir))]));

const zaman = (d: Date, tz: string) =>
  new Intl.DateTimeFormat("tr-TR", { dateStyle: "long", timeStyle: "medium", timeZone: tz }).format(d) + ` (${tz})`;

export async function verificationPdf(r: VerificationReport, tz = "Europe/Istanbul"): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  doc.registerFontkit(fontkit);
  const [regular, bold] = await loadFonts();
  const font = await doc.embedFont(regular, { subset: true });
  const fontB = await doc.embedFont(bold, { subset: true });
  doc.setTitle(`Ek doğrulama raporu — ${r.dosya_adi}`);
  doc.setCreator("SyncHUB Zaman Servisi");
  doc.setCreationDate(r.olusturma_zamani);

  const W = 595.28;
  const H = 841.89;
  const M = 50;
  let page: PDFPage = doc.addPage([W, H]);
  let y = H - M;

  const newPageIfNeeded = (h: number) => {
    if (y - h < M) {
      page = doc.addPage([W, H]);
      y = H - M;
    }
  };
  /** Metni sütun genişliğine kelime kelime sarar; sığmayan tek kelime (ör. özet) harf harf bölünür. */
  const wrap = (text: string, f: PDFFont, size: number, width: number): string[] => {
    const fits = (t: string) => f.widthOfTextAtSize(t, size) <= width;
    const out: string[] = [];
    let line = "";
    for (const word of text.split(" ")) {
      const candidate = line ? `${line} ${word}` : word;
      if (fits(candidate)) {
        line = candidate;
        continue;
      }
      if (line) out.push(line);
      line = "";
      for (const ch of word) {
        if (!fits(line + ch)) {
          out.push(line);
          line = "";
        }
        line += ch;
      }
    }
    if (line) out.push(line);
    return out.length ? out : [""];
  };
  const text = (s: string, o: { f?: PDFFont; size?: number; x?: number; width?: number; color?: ReturnType<typeof rgb> } = {}) => {
    const size = o.size ?? 10;
    const f = o.f ?? font;
    const lines = wrap(s, f, size, o.width ?? W - 2 * M - (o.x ?? 0));
    for (const l of lines) {
      newPageIfNeeded(size + 4);
      page.drawText(l, { x: M + (o.x ?? 0), y: y - size, size, font: f, color: o.color ?? rgb(0.1, 0.1, 0.1) });
      y -= size + 4;
    }
  };
  const row = (label: string, value: string) => {
    const startY = y;
    text(label, { f: fontB, size: 9, width: 140 });
    const afterLabel = y;
    y = startY;
    text(value, { size: 9, x: 150, width: W - 2 * M - 150 });
    y = Math.min(y, afterLabel) - 2;
  };

  text("Ek doğrulama raporu", { f: fontB, size: 16 });
  y -= 4;
  text(
    r.eslesiyor
      ? "SONUÇ: Dosya, yüklendiği andaki haliyle aynıdır (SHA-256 özetleri eşleşiyor)."
      : "SONUÇ: UYUŞMAZLIK — depodaki dosyanın özeti kayıtlı özetle eşleşmiyor.",
    { f: fontB, size: 11, color: r.eslesiyor ? rgb(0.05, 0.45, 0.2) : rgb(0.75, 0.1, 0.1) },
  );
  y -= 8;

  row("Dosya adı", r.dosya_adi);
  row("Ek kimliği", r.id);
  row("Bağlı kayıt", r.kayit_turu);
  row("Tür / boyut", `${r.mime} · ${r.boyut_bayt.toLocaleString("tr-TR")} bayt`);
  row("Kayıtlı SHA-256", r.sha256_kayitli);
  row("Hesaplanan SHA-256", r.sha256_hesaplanan);
  row("Yükleyen", `${r.yukleyen}${r.kaynak ? ` (${r.kaynak})` : ""}`);
  row("Yükleme zamanı", `${zaman(r.yukleme_zamani, tz)} — sunucu zamanı`);
  row("Çekim zamanı (EXIF)", r.cekim_zamani ? zaman(r.cekim_zamani, tz) : "—");
  row("Değiştirilemezlik", `Nesne kilidi (yönetişim modu) ${zaman(r.kilit_bitis, tz)} tarihine kadar`);
  row("Durum", r.durum);
  y -= 8;

  text(`Erişim geçmişi (${r.erisimler.length})`, { f: fontB, size: 11 });
  if (r.erisimler.length === 0) text("Kayıtlı erişim yok.", { size: 9 });
  for (const e of r.erisimler) text(`${zaman(e.zaman, tz)} — ${e.kim} — ${e.tur}`, { size: 9 });
  y -= 12;

  text(
    `Bu rapor ${zaman(r.olusturma_zamani, tz)} tarihinde ${r.olusturan} için SyncHUB Zaman Servisi tarafından, dosya depodan okunup ` +
      "özeti yeniden hesaplanarak üretilmiştir. Özet, dosyanın sıkıştırılmadan ve şifrelenmeden önceki ham hali üzerinden hesaplanır.",
    { size: 8, color: rgb(0.35, 0.35, 0.35) },
  );
  return doc.save();
}
