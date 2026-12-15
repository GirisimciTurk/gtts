import { z } from "zod";
import { CorrectionChange } from "./approvals.js";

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

/** Benim günüm'deki düzeltme talebi (kendi talebim). */
export const MyDayCorrection = z.object({
  id: z.uuid(),
  tur: z.enum(["SINIFLANDIRMA", "GOREV", "SAHA", "MESAI"]),
  yeni_deger: CorrectionChange,
  gerekce: z.string(),
  durum: z.enum(["BEKLIYOR", "ONAYLANDI", "REDDEDILDI"]),
  talep_zamani: Timestamp,
  karar_zamani: Timestamp.nullable(),
  karar_gerekcesi: z.string().nullable(),
});

/** Düzeltme formu için bağlam: talep açılabilir mi, aralık en geç nereye kadar, hangi görevlere yazılabilir. */
export const MyDayCorrectionContext = z.object({
  /** Gün başladıysa true (düzeltme yalnızca geçmiş saatler için). */
  acik: z.boolean(),
  /** İş gününün başı (05:00). */
  gun_baslangic: Timestamp,
  /** Aralığın ya da saatin en geç olabileceği an: gün sonu ya da şimdi. */
  en_gec: Timestamp,
  /**
   * GOREV düzeltmesinde seçilebilen görevler: bana atanmış açık görevler ve o gün çalışılanlar (o gün
   * çalışılıp sonradan iptal edilen görev IPTAL durumuyla gelir).
   */
  gorevler: z.array(z.object({ id: z.uuid(), baslik: z.string(), durum: z.enum(["ACIK", "TAMAMLANDI", "IPTAL"]) })),
});

export const MyDayResponse = z.object({
  ozet: DaySummary,
  zaman_cizelgesi: z.array(TimelineEntry),
  /** O günün düzeltme talepleri (yeniden eskiye). */
  duzeltmeler: z.array(MyDayCorrection),
  duzeltme_baglami: MyDayCorrectionContext,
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
  ad_soyad: z.string().nullable(),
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

/** GET /agent/day/{tarih}/summary — tepsi panelinin ("Bugünüm") içeriği: o ana kadarki gün özeti. */
export const AgentDaySummaryResponse = z.object({
  ozet: DaySummary,
  /** Sabah planı girildi mi. */
  plan_girildi: z.boolean(),
  /** Akşam raporu onaylandı (gün kapandı) mı. */
  gun_kapandi: z.boolean(),
  /** Günlük mola hakkı (sn): kişide ya da ekibinde tanımlı değilse null (sınır yok). Kalan = hak − ozet.mola_sn. */
  mola_hakki_sn: z.number().int().nullable(),
});
export type AgentDaySummaryResponse = z.infer<typeof AgentDaySummaryResponse>;
