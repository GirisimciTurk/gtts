/**
 * Şirketin şehirleri, saat dilimleri ve Altın Çakışma Penceresi (SynergyHub). Bağımlılığı yok: toplu aktarım
 * ayrıştırıcısıyla birlikte Node testlerinde de yüklenir.
 */

/** Şirketin şehirleri: seçilince saat dilimi ve ülke de dolar. Ankara ile İstanbul aynı saattedir. */
export const SEHIRLER = [
  { ad: "İstanbul", saat_dilimi: "Europe/Istanbul", ulke: "TR" },
  { ad: "Ankara", saat_dilimi: "Europe/Istanbul", ulke: "TR" },
  { ad: "Berlin", saat_dilimi: "Europe/Berlin", ulke: "DE" },
  { ad: "Boston", saat_dilimi: "America/New_York", ulke: "US" },
] as const;

const harfKatla = (s: string) =>
  s.trim().toLocaleLowerCase("tr").replace(/ı/g, "i").replace(/ş/g, "s").replace(/ç/g, "c").replace(/ğ/g, "g").replace(/ö/g, "o").replace(/ü/g, "u");

/** "istanbul", "BOSTON", "İstanbul" → SEHIRLER'deki kayıt. */
export const sehirBul = (ad: string) => SEHIRLER.find((s) => harfKatla(s.ad) === harfKatla(ad));

/**
 * Altın Çakışma Penceresi: dört şehrin aynı anda çevrimiçi olduğu ortak saat (İstanbul saatiyle). Tam
 * zamanlılar için ortak toplantı saati; serbest uzmanlar için gönüllü iletişim aralığıdır, zorunlu değildir.
 */
export const CAKISMA = { baslangic: "16:30", bitis: "19:30", saat_dilimi: "Europe/Istanbul" } as const;

/** Bir anın verilen saat dilimindeki "HH:MM" yazımı. */
export function saatDilimde(an: Date, saatDilimi: string): string {
  return new Intl.DateTimeFormat("tr-TR", { timeZone: saatDilimi, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(an);
}

/** Saat diliminin o andaki UTC farkı (dk). */
function farkDk(an: Date, saatDilimi: string): number {
  const p = new Intl.DateTimeFormat("en-US", {
    timeZone: saatDilimi,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).formatToParts(an);
  const g = (t: string) => Number(p.find((x) => x.type === t)!.value);
  return Math.round((Date.UTC(g("year"), g("month") - 1, g("day"), g("hour"), g("minute")) - Math.floor(an.getTime() / 60000) * 60000) / 60000);
}

/**
 * Verilen günün "HH:MM" yerel saatinin anı. Yaz saati geçişleri (Berlin, Boston) bu yüzden doğru çıkar:
 * 16:30 İstanbul kışın Boston'da 08:30, yazın 09:30'dur.
 */
export function yerelAn(tarih: string, saat: string, saatDilimi: string): Date {
  const [y, m, d] = tarih.split("-").map(Number);
  const [h, dk] = saat.split(":").map(Number);
  const tahmin = Date.UTC(y!, m! - 1, d!, h!, dk!);
  const ilk = tahmin - farkDk(new Date(tahmin), saatDilimi) * 60000;
  return new Date(tahmin - farkDk(new Date(ilk), saatDilimi) * 60000);
}
