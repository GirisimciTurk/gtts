/**
 * Yıllık ücretli izin hak edişi. Şartname v2 → Yıllık izin bakiyesi; İş Kanunu m.53:
 * hizmet süresi 1–5 yıl (5 dahil) 14 gün, 5'ten fazla 15'ten az 20 gün, 15 yıl ve üstü 26 gün;
 * 18 ve daha küçük yaştaki ile 50 ve daha büyük yaştaki işçilere 20 günden az olamaz.
 * Çalışan, işe giriş tarihinin her yıl dönümünde o kıdem yılının hakkını kazanır. Sözleşmeyle
 * daha fazla gün tanımlanabilir (İK düzeltmesi). Yalnızca Türkiye'deki çalışanlara uygulanır;
 * başka ülke hukukuna tabi çalışanın hakkı İK tarafından girilir.
 */

export function entitlementDays(serviceYears: number, ageAtAnniversary: number | null): number {
  const base = serviceYears <= 5 ? 14 : serviceYears < 15 ? 20 : 26;
  const protectedAge = ageAtAnniversary !== null && (ageAtAnniversary <= 18 || ageAtAnniversary >= 50);
  return protectedAge ? Math.max(base, 20) : base;
}

function anniversary(start: string, years: number): string {
  const [y, m, d] = start.split("-").map(Number) as [number, number, number];
  // 29 Şubat'ta işe girenin yıl dönümü artık olmayan yıllarda 28 Şubat'tır.
  const date = new Date(Date.UTC(y + years, m - 1, d));
  if (date.getUTCMonth() !== m - 1) date.setUTCDate(0);
  return date.toISOString().slice(0, 10);
}

function ageOn(birth: string, on: string): number {
  const [by, bm, bd] = birth.split("-").map(Number) as [number, number, number];
  const [y, m, d] = on.split("-").map(Number) as [number, number, number];
  return y - by - (m < bm || (m === bm && d < bd) ? 1 : 0);
}

export interface Accrual {
  /** Kaçıncı kıdem yılı (1 = ilk yıl dönümü). */
  yil: number;
  tarih: string;
  gun: number;
}

/** `bugun`e kadar (dahil) dolmuş bütün yıl dönümlerinin hak edişleri; ayrılıştan sonrakiler hariç. */
export function accruals(iseGiris: string, dogum: string | null, bugun: string, ayrilis: string | null = null): Accrual[] {
  const out: Accrual[] = [];
  const limit = ayrilis && ayrilis < bugun ? ayrilis : bugun;
  for (let yil = 1; ; yil++) {
    const tarih = anniversary(iseGiris, yil);
    if (tarih > limit) break;
    out.push({ yil, tarih, gun: entitlementDays(yil, dogum ? ageOn(dogum, tarih) : null) });
  }
  return out;
}
