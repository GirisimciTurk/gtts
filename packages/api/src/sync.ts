import { z } from "zod";

/**
 * POST /sync/employees — CRM'in personel ve organizasyon değişikliklerini Zaman Servisine itmesi.
 * Yalnızca CRM servis hesabı (OAuth2 client credentials) çağırır; kişi verisi döndürmez.
 * Kayıtlar CRM kimlikleriyle eşlenir ve olduğu gibi yazılır (upsert): ilk kurulumda tam liste,
 * sonra yalnızca değişen kayıtlar gönderilir. Bir kaydın hatası yalnızca o kaydı düşürür.
 */

const LocalTime = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "SS:DD biçiminde olmalı");

export const SyncUnit = z.object({
  crm_birim_id: z.string().min(1).max(100),
  ad: z.string().min(1).max(200),
  tur: z.enum(["SIRKET", "DEPARTMAN", "EKIP"]),
  /** Üst birimin CRM kimliği; şirket için null. */
  ust_birim_id: z.string().min(1).max(100).nullable(),
  /** Birimin yöneticisinin CRM personel numarası. */
  yonetici_crm_personel_id: z.string().min(1).max(100).nullable(),
});

export const SyncEmployee = z.object({
  crm_personel_id: z.string().min(1).max(100),
  ad_soyad: z.string().min(1).max(200),
  eposta: z.email().max(200),
  /** Zaman Servisindeki ofis kodu (offices.kod); null: atanmamış. */
  ofis_kodu: z.string().min(1).max(50).nullable(),
  ulke: z.string().regex(/^[A-Z]{2}$/, "ISO 3166-1 alfa-2 (ör. TR, US)"),
  /** IANA saat dilimi, ör. Europe/Istanbul, America/New_York. */
  saat_dilimi: z.string().min(1).max(100),
  mesai_baslangic: LocalTime.nullable(),
  mesai_bitis: LocalTime.nullable(),
  /** ISO günleri: 1 = Pazartesi … 7 = Pazar. */
  calisma_gunleri: z.array(z.number().int().min(1).max(7)).min(1).max(7),
  ise_giris: z.iso.date().nullable(),
  dogum_tarihi: z.iso.date().nullable(),
  ayrilis: z.iso.date().nullable(),
  aktif: z.boolean(),
  /**
   * Çalışanın şu anki ekibi ve o ekipte başlangıç tarihi. Değişirse önceki üyelik yeni
   * başlangıçta kapanır (görünürlük tarihlidir). null: hiçbir ekipte değil (açık üyelik bugün kapanır).
   */
  ekip: z.object({ crm_birim_id: z.string().min(1).max(100), baslangic: z.iso.date() }).nullable(),
});

export const SyncRequest = z.object({
  birimler: z.array(SyncUnit).max(1000).default([]),
  personel: z.array(SyncEmployee).max(5000).default([]),
});
export type SyncRequest = z.infer<typeof SyncRequest>;

const Counts = z.object({ eklenen: z.number().int(), guncellenen: z.number().int() });

export const SyncResponse = z.object({
  birimler: Counts,
  personel: Counts,
  /** Yazılamayan kayıtlar; diğerleri yazılmıştır. */
  hatalar: z.array(z.object({ kayit: z.string(), hata: z.string() })),
});
export type SyncResponse = z.infer<typeof SyncResponse>;
