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

/**
 * Yönetici vekaleti. Vekil, süre boyunca vekalet verenin birimlerini görür ve onaylarını alır.
 * Aynı `crm_vekalet_id` ile yeniden gönderim günceller; `iptal: true` vekaleti o anda sona erdirir
 * (kayıt silinmez). Süresi bitince kendiliğinden sona erer. Her değişiklik denetim kaydına yazılır.
 */
export const SyncDelegation = z.object({
  crm_vekalet_id: z.string().min(1).max(100),
  /** Vekalet veren yönetici (en az bir birimin yöneticisi olmalı). */
  veren_crm_personel_id: z.string().min(1).max(100),
  vekil_crm_personel_id: z.string().min(1).max(100),
  baslangic: z.iso.datetime({ offset: true }),
  bitis: z.iso.datetime({ offset: true }),
  gerekce: z.string().max(500).nullable().default(null),
  iptal: z.boolean().default(false),
});

export const SyncRequest = z.object({
  birimler: z.array(SyncUnit).max(1000).default([]),
  personel: z.array(SyncEmployee).max(5000).default([]),
  vekaletler: z.array(SyncDelegation).max(1000).default([]),
});
export type SyncRequest = z.infer<typeof SyncRequest>;

const Counts = z.object({ eklenen: z.number().int(), guncellenen: z.number().int() });

export const SyncResponse = z.object({
  birimler: Counts,
  personel: Counts,
  vekaletler: Counts.extend({ iptal_edilen: z.number().int() }),
  /** Yazılamayan kayıtlar; diğerleri yazılmıştır. */
  hatalar: z.array(z.object({ kayit: z.string(), hata: z.string() })),
});
export type SyncResponse = z.infer<typeof SyncResponse>;

/**
 * GET /sync/people — giriş kimliği sağlayıcısının (CRM) SyncHUB'daki personeli öğrenmesi (servis hesabı).
 * 2026-12-04 kararıyla personel SyncHUB'da yönetilir; CRM girişte e-postayı personel numarasına bu
 * listeyle eşler. Yalnızca giriş için gereken alanlar döner.
 */
export const SyncPeopleResponse = z.object({
  kisiler: z.array(
    z.object({ crm_personel_id: z.string(), eposta: z.string().nullable(), ad_soyad: z.string().nullable(), aktif: z.boolean() }),
  ),
});
export type SyncPeopleResponse = z.infer<typeof SyncPeopleResponse>;
