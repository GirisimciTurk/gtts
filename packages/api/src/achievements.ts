import { z } from "zod";

/**
 * Birleşik Başarı Puanı (BP), Günün Yıldızı, Haftanın En İyisi (MVP) ve aylık kademe (SynergyHub).
 *
 * BP kalemleri: onaylı çalışma saati (tam zamanlıda kapanmış günün net çalışması, serbest uzmanda onaylanan
 * iş beyanı) +2 BP/saat; tamamlanan görev kartı +10 BP/story point; alınan kupa +3 BP; Soru Sor'da kabul
 * edilen yanıt (Bilgelik Kupası) +40 BP. Gün kişinin saat dilimindedir; gün herkes için kapanınca kalemler
 * deftere yazılır ve değişmez (kesinleşme). Günün Yıldızı o günün katkı puanında (saat hariç BP) birincidir;
 * Haftanın En İyisi pazartesi–pazar, kademe takvim ayı toplam BP'siyle belirlenir. Eşitlikte eşit olanların
 * hepsi kazanır. Ödüller USD'dir: tam zamanlıya performans primi, serbest uzmana başarıya bağlı ek hizmet
 * bedeli (success fee); ücretli izin ve eğitim bütçesi yalnızca tam zamanlıya.
 */
export const BP_KURALI = { saat: 2, story_point: 10, kupa: 3, bilgelik: 40 } as const;
export const GUNUN_YILDIZI_ODULU = 25;
export const MVP_ODULU = 100;

export const KADEME_KODLARI = ["BRONZ", "GUMUS", "ALTIN", "SUPERNOVA"] as const;
export const Kademe = z.enum(KADEME_KODLARI);
export type Kademe = z.infer<typeof Kademe>;
/** Artan eşik sırasıyla; ayın toplam BP'si eşiği geçen en yüksek kademe verilir. */
export const KADEMELER: readonly { kod: Kademe; esik: number; tutar: number; izin_gun: number; egitim_butcesi: boolean }[] = [
  { kod: "BRONZ", esik: 600, tutar: 150, izin_gun: 0, egitim_butcesi: false },
  { kod: "GUMUS", esik: 900, tutar: 350, izin_gun: 1, egitim_butcesi: false },
  { kod: "ALTIN", esik: 1200, tutar: 750, izin_gun: 0, egitim_butcesi: true },
  { kod: "SUPERNOVA", esik: 1500, tutar: 1500, izin_gun: 2, egitim_butcesi: false },
];

export const BP_KALEMLERI = ["MESAI", "BEYAN", "KART", "KUPA", "BILGELIK"] as const;
export const BpKalemi = z.enum(BP_KALEMLERI);
export const ODUL_TURLERI = ["GUNUN_YILDIZI", "HAFTANIN_MVP", "AYLIK_KADEME"] as const;
/** Tam zamanlıda bordroya performans primi, serbest uzmanda faturaya başarıya bağlı ek hizmet bedeli. */
export const ODEME_TURLERI = ["PERFORMANS_PRIMI", "SUCCESS_FEE"] as const;

const Ay = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, "YYYY-AA");
const Kisi = z.object({ employee_id: z.uuid(), ad_soyad: z.string().nullable(), sehir: z.string().nullable() });

export const AchievementEntry = z.object({
  gun: z.iso.date(),
  tur: BpKalemi,
  /** MESAI ve BEYAN'da dakika, KART'ta story point, KUPA ve BILGELIK'te 1. */
  miktar: z.number().int(),
  bp: z.number().int(),
  /** Kartın (beyanda beyan edilen kartın) başlığı ya da kupanın türü. */
  aciklama: z.string().nullable(),
  /** Gün kesinleşmediyse false: kalem değişebilir (ör. kupa gizlenir, kart yeniden açılır). */
  kesin: z.boolean(),
});
export type AchievementEntry = z.infer<typeof AchievementEntry>;

export const AchievementDay = z.object({
  gun: z.iso.date(),
  bp: z.number().int(),
  /** Saat kalemleri hariç BP: Günün Yıldızı bununla seçilir. */
  katki: z.number().int(),
  kesin: z.boolean(),
});

export const Award = z.object({
  id: z.uuid(),
  tur: z.enum(ODUL_TURLERI),
  /** Gün, hafta (pazartesi) ya da ay (ayın 1'i). */
  donem: z.iso.date(),
  calisan: Kisi,
  bp: z.number().int(),
  katki: z.number().int().nullable(),
  kademe: Kademe.nullable(),
  tutar: z.number(),
  para_birimi: z.literal("USD"),
  odeme_turu: z.enum(ODEME_TURLERI),
  izin_gun: z.number().int(),
  egitim_butcesi: z.boolean(),
  zaman: z.iso.datetime({ offset: true }),
});
export type Award = z.infer<typeof Award>;

/** GET /me/achievements — ay verilmezse bu ay (kişinin saat diliminde). */
export const MyAchievementsQuery = z.object({ ay: Ay.optional() });
export const MyAchievementsResponse = z.object({
  ay: Ay,
  bu_ay: Ay,
  /** Kesinleşmemiş günler dahil. */
  toplam_bp: z.number().int(),
  kesin_bp: z.number().int(),
  /** toplam_bp'nin ulaştığı kademe (ay bitince kesinleşir). */
  kademe: Kademe.nullable(),
  sonraki: z.object({ kademe: Kademe, esik: z.number().int(), kalan: z.number().int() }).nullable(),
  gunler: z.array(AchievementDay),
  kalemler: z.array(AchievementEntry),
  oduller: z.array(Award),
});
export type MyAchievementsResponse = z.infer<typeof MyAchievementsResponse>;

/** GET /achievements/hall — onur listesi: son 14 günün yıldızları, son 8 haftanın en iyileri. */
export const HallResponse = z.object({
  yildizlar: z.array(Award),
  mvpler: z.array(Award),
  /** Son kesinleşen gün; hiç yoksa null. */
  son_gun: z.iso.date().nullable(),
  /** İsteyen son kesinleşen günün yıldızı / son kesinleşen haftanın en iyisiyse o dönem (ana ekran rozeti). */
  rozet: z.object({ yildiz: z.iso.date().nullable(), mvp: z.iso.date().nullable() }),
});
export type HallResponse = z.infer<typeof HallResponse>;

/** GET /achievements/awards — bir ayın bütün ödülleri (İK ve muhasebe; hakediş girdisi). */
export const AwardsQuery = z.object({ ay: Ay });
export const AwardsResponse = z.object({
  ay: Ay,
  oduller: z.array(Award),
  /** USD toplamı. */
  toplam: z.number(),
});
export type AwardsResponse = z.infer<typeof AwardsResponse>;
