import { z } from "zod";

/**
 * Kahve Ruleti (Random Coffee Roulette, SynergyHub). Gönüllüdür: katılan kişiler her hafta (İstanbul takvimi,
 * pazartesi) farklı şehirlerden rastgele ikililere eşleşir (tek sayıda bir grup üçlü olur); son haftaların eşleri
 * mümkünse tekrar etmez. 15 dakikalık tanışma sohbeti için Altın Çakışma Penceresi önerilir. Grubun herkesi
 * "görüştük" deyince her birine +10 Sinerji Kupası verilir. Görüşme eşleşme haftası ve sonraki hafta içinde
 * işaretlenebilir.
 */
export const KAHVE_SAAT_DILIMI = "Europe/Istanbul";
/** Eşleşme haftasından sonra "görüştük" denebilecek ek gün. */
export const KAHVE_EK_GUN = 7;
/** Bu kadar haftalık eşler mümkünse yeniden eşleşmez. */
export const KAHVE_TEKRAR_HAFTA = 4;

const Kisi = z.object({ employee_id: z.uuid(), ad_soyad: z.string().nullable(), sehir: z.string().nullable() });

export const CoffeeMatch = z.object({
  id: z.uuid(),
  /** Eşleşme haftasının pazartesisi (İstanbul). */
  hafta: z.iso.date(),
  uyeler: z.array(Kisi.extend({ saat_dilimi: z.string(), gorustu: z.boolean() })),
  /** Bu kişi görüştük dedi mi. */
  gorustum: z.boolean(),
  /** Herkes görüştük dedi; Sinerji Kupası verildi. */
  tamamlandi: z.boolean(),
  /** "Görüştük" bu ana kadar işaretlenebilir. */
  son_zaman: z.iso.datetime({ offset: true }),
});
export type CoffeeMatch = z.infer<typeof CoffeeMatch>;

export const MyCoffeeResponse = z.object({
  katiliyor: z.boolean(),
  /** Bu haftanın pazartesisi (İstanbul). */
  hafta: z.iso.date(),
  /** Bu haftanın eşleşmesi yapıldı mı (yapılmadıysa günlük iş yakında yapar). */
  bu_hafta_eslesti: z.boolean(),
  /** Bu haftanın ve son haftaların eşleşmeleri (yeniden eskiye, en fazla 8). */
  eslesmeler: z.array(CoffeeMatch),
  sinerji_puani: z.number().int(),
});
export type MyCoffeeResponse = z.infer<typeof MyCoffeeResponse>;

/** PUT /coffee/optin */
export const CoffeeOptin = z.object({ katil: z.boolean() });
export const CoffeeMatchParams = z.object({ id: z.uuid() });
export const CoffeeDoneResponse = z.object({ eslesme: CoffeeMatch, sinerji_puani: z.number().int().nullable() });

/** GET /coffee/stats — İK: son haftaların katılımı. */
export const CoffeeStatsResponse = z.object({
  katilimci: z.number().int(),
  haftalar: z.array(z.object({ hafta: z.iso.date(), katilimci: z.number().int(), eslesme: z.number().int(), tamamlanan: z.number().int() })),
});
export type CoffeeStatsResponse = z.infer<typeof CoffeeStatsResponse>;
