import { z } from "zod";

/**
 * POST /manage/employees/{id}/password-reset — CRM, bir yöneticinin ya da İK'nın başka birinin şifresini
 * sıfırlamasına (geçici şifre vermesine) bu uç 200 dönerse izin verir · 2026-12-05. Şifre Zaman Servisine
 * gönderilmez; uç yalnızca yetkiyi denetler, denetim kaydına SIFRE_SIFIRLAMA yazar ve kişiye bildirir.
 *
 * Kurallar: yapan, hedefin birimini kapsayan PERSONEL_DUZENLE'ye sahip; hedef etkin, yapanın kendisi değil,
 * genel müdür değil, yapanın yöneticisi (vekalet dahil) değil ve yapanda olmayan bir yetkisi yok (SyncHUB'daki
 * yetkileri, yöneticiliği ve CRM token rolleri yapanın aynı yetkisinin kapsamında).
 */
export const PasswordResetRequest = z.object({
  /** Hedefin CRM personel numarası (CRM şifreyi bu numaraya yazar); kişiyle uyuşmazsa 409. */
  crm_personel_id: z.string().min(1).max(100),
  /**
   * Hedefin CRM token rolleri (IK, MUHASEBE, SISTEM_YONETICISI): Zaman Servisi bunları saklamaz, hedefin
   * yetkileri bunlarla hesaplanır. Bilinmeyen roller yok sayılır.
   */
  hedef_roller: z.array(z.string().max(50)).max(20).default([]),
});
export type PasswordResetRequest = z.infer<typeof PasswordResetRequest>;

export const PasswordResetResponse = z.object({
  employee_id: z.uuid(),
  crm_personel_id: z.string(),
  ad_soyad: z.string().nullable(),
});
export type PasswordResetResponse = z.infer<typeof PasswordResetResponse>;
