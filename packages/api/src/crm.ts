import { z } from "zod";

/**
 * CRM ekranlarının kullandığı uç noktalar: "Benim günüm" ve "Canlı durum".
 * İstekler oturumdaki kullanıcının CRM tarafından üretilmiş kısa ömürlü JWT'sini taşır.
 */

const Timestamp = z.iso.datetime({ offset: true });
export const BusinessDate = z.iso.date();

/** Zaman kategorileri, öncelik sırasıyla (şartname v2 → Zaman hesaplama kuralları). */
export const TIME_CATEGORIES = [
  "TOPLANTI",
  "MOLA",
  "SAHA",
  "DIGER",
  "GOREV",
  "GOREVSIZ",
  "ACIKLANMAMIS",
] as const;
export const TimeCategory = z.enum(TIME_CATEGORIES);
export type TimeCategory = z.infer<typeof TimeCategory>;

/** Gün durumları, öncelik sırasıyla (şartname v2 → Gün durumları). */
export const DAY_STATUSES = [
  "RAPORLU",
  "TATIL",
  "IZIN",
  "YARIM_GUN_TATIL",
  "YARIM_GUN_IZIN",
  "SAATLIK_IZIN",
  "SAHA",
  "HAFTA_TATILI",
  "NORMAL",
] as const;
export const DayStatus = z.enum(DAY_STATUSES);
export type DayStatus = z.infer<typeof DayStatus>;

/** Süreler saniye cinsindendir. */
export const DaySummary = z.object({
  tarih: BusinessDate,
  gun_durumu: DayStatus,
  gelis: Timestamp.nullable(),
  cikis: Timestamp.nullable(),
  /** Çıkış kapanış olayı olmadan, son HEARTBEAT'ten belirlendi. */
  tahmini_cikis: z.boolean(),
  /** Gün hâlâ sürüyor; değerler o ana kadardır. */
  devam_ediyor: z.boolean(),
  /** Gün kapandı ve özet kaydedildi (05:00 sonrası hesaplama işi). */
  kesin: z.boolean(),
  ofis: z.string().nullable(),
  mesai_sn: z.number().int(),
  net_calisma_sn: z.number().int(),
  aktif_sn: z.number().int(),
  toplanti_sn: z.number().int(),
  mola_sn: z.number().int(),
  saha_sn: z.number().int(),
  diger_sn: z.number().int(),
  aciklanmamis_sn: z.number().int(),
  /** GÖREV ÷ aktif süre; aktif süre yoksa null. */
  gorev_orani: z.number().nullable(),
  beklenen_sn: z.number().int(),
  tatil_calismasi_sn: z.number().int(),
  gunluk_sinir_asildi: z.boolean(),
});
export type DaySummary = z.infer<typeof DaySummary>;

export const TimelineEntry = z.object({
  baslangic: Timestamp,
  bitis: Timestamp,
  kategori: TimeCategory,
  task_id: z.uuid().nullable(),
  calendar_event_id: z.uuid().nullable(),
});
export type TimelineEntry = z.infer<typeof TimelineEntry>;

export const MyDayParams = z.object({ tarih: BusinessDate });

export const MyDayResponse = z.object({
  ozet: DaySummary,
  zaman_cizelgesi: z.array(TimelineEntry),
});
export type MyDayResponse = z.infer<typeof MyDayResponse>;

export const MyWeekQuery = z.object({
  /** Haftanın herhangi bir günü; yoksa bugün. Hafta Pazartesi başlar. */
  tarih: BusinessDate.optional(),
});

export const WeekTotals = z.object({
  mesai_sn: z.number().int(),
  net_calisma_sn: z.number().int(),
  aktif_sn: z.number().int(),
  toplanti_sn: z.number().int(),
  mola_sn: z.number().int(),
  aciklanmamis_sn: z.number().int(),
  beklenen_sn: z.number().int(),
  tatil_calismasi_sn: z.number().int(),
});

export const MyWeekResponse = z.object({
  hafta_baslangic: BusinessDate,
  gunler: z.array(DaySummary),
  toplam: WeekTotals,
});
export type MyWeekResponse = z.infer<typeof MyWeekResponse>;

/**
 * Canlı durum. UZAKTA: gün içinde boşta ya da ekranı kilitli (henüz sınıflandırılmamış).
 * İzin türü gösterilmez; raporlu gün de IZINLI görünür.
 */
export const PRESENCE_STATES = ["AKTIF", "UZAKTA", "TOPLANTIDA", "SAHADA", "IZINLI", "CEVRIMDISI"] as const;
export const PresenceState = z.enum(PRESENCE_STATES);
export type PresenceState = z.infer<typeof PresenceState>;

export const PresenceQuery = z.object({
  ofis: z.coerce.number().int().positive().optional(),
});

export const PresenceItem = z.object({
  employee_id: z.uuid(),
  crm_personel_id: z.string(),
  ofis_id: z.number().int().nullable(),
  durum: PresenceState,
  /** Bugünkü geliş; yalnızca saat, süre bilgisi verilmez. */
  gelis: Timestamp.nullable(),
});

export const PresenceResponse = z.object({
  zaman: Timestamp,
  kisiler: z.array(PresenceItem),
});
export type PresenceResponse = z.infer<typeof PresenceResponse>;

/** GET /me/leave-balance — yıllık izin bakiyesi ve hareketleri (yeniden eskiye). */
export const LeaveBalanceResponse = z.object({
  /** Kalan gün: hak ediş + düzeltme − kullanım. */
  bakiye_gun: z.number(),
  hareketler: z.array(
    z.object({
      hareket: z.enum(["HAK_EDIS", "KULLANIM", "DUZELTME"]),
      gun: z.number(),
      zaman: Timestamp,
      gerekce: z.string().nullable(),
    }),
  ),
});

/** GET /me/access-log — verimi kim, ne zaman, hangi kapsamda ve hangi gerekçeyle görüntüledi (son 90 gün). */
export const AccessLogResponse = z.object({
  kayitlar: z.array(
    z.object({
      zaman: Timestamp,
      goruntuleyen: z.object({ employee_id: z.uuid(), ad_soyad: z.string().nullable() }),
      kapsam: z.string(),
      gerekce: z.string().nullable(),
    }),
  ),
});
