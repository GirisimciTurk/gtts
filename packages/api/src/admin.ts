import { z } from "zod";

/**
 * Yönetim uçları (CRM, sistem yöneticisi rolü). Şartname v2 → Roller → Sistem yöneticisi:
 * "kişi verisine erişim yok; yalnızca ayarlar, cihazlar ve sistem sağlığı". Her değişiklik
 * denetim kaydına (audit_log) yazılır.
 */

const Timestamp = z.iso.datetime({ offset: true });
const LocalTime = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "SS:DD biçiminde olmalı");
const Mac = z.string().regex(/^([0-9a-f]{2}:){5}[0-9a-f]{2}$/i, "aa:bb:cc:dd:ee:ff biçiminde olmalı");

export const AdminDevice = z.object({
  id: z.uuid(),
  sahip: z.object({ crm_personel_id: z.string(), ad_soyad: z.string().nullable() }),
  platform: z.enum(["windows", "macos", "linux"]),
  sahiplik: z.enum(["SIRKET", "KISISEL"]),
  cihaz_adi: z.string().nullable(),
  ofis_kodu: z.string().nullable(),
  kayit_zamani: Timestamp,
  sertifika_bitis: Timestamp.nullable(),
  aktif: z.boolean(),
  devre_disi_zamani: Timestamp.nullable(),
  devre_disi_gerekce: z.string().nullable(),
});
export const AdminDevicesResponse = z.object({ cihazlar: z.array(AdminDevice) });
export const AdminDeviceParams = z.object({ id: z.uuid() });
export const DisableDeviceRequest = z.object({ gerekce: z.string().trim().min(3).max(300) });

export const AdminOffice = z.object({
  kod: z.string().min(1).max(50),
  ad: z.string().min(1).max(200),
  tur: z.enum(["OFIS", "YURT_DISI"]),
  /** Varsayılan ağ geçidinin MAC adresleri (ofis doğrulaması). */
  ag_gecidi_maclari: z.array(Mac).max(20),
  ogle_baslangic: LocalTime.nullable(),
  ogle_bitis: LocalTime.nullable(),
  saat_dilimi: z.string().min(1).max(100),
  /** Ofis müdürünün CRM personel numarası; yoksa null. */
  mudur_crm_personel_id: z.string().min(1).max(100).nullable(),
});
export type AdminOffice = z.infer<typeof AdminOffice>;
export const AdminOfficesResponse = z.object({ ofisler: z.array(AdminOffice) });
export const AdminOfficeParams = z.object({ kod: z.string().min(1).max(50) });
export const AdminOfficeUpsert = AdminOffice.omit({ kod: true });
