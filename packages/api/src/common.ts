import { z } from "zod";

/** Tüm hata yanıtlarının ortak biçimi. */
export const ErrorResponse = z.object({
  hata: z.string(),
  /** Makinenin okuyacağı neden; ör. ajana CIHAZ_DEVRE_DISI (403) ve CIHAZ_SILINDI (410). */
  kod: z.string().optional(),
  ayrinti: z.unknown().optional(),
});
export type ErrorResponse = z.infer<typeof ErrorResponse>;

/** Ajanın uzaktan komut olarak yorumladığı ret kodları (bkz. server auth/agent-auth.ts). */
export const DEVICE_DISABLED_CODE = "CIHAZ_DEVRE_DISI";
export const DEVICE_DELETED_CODE = "CIHAZ_SILINDI";
/** Cihazın çalışanı ayrıldı: ajan kimliği siler ve bilgisayarı yeniden kayda açar (devralan kendi hesabıyla girer). */
export const EMPLOYEE_INACTIVE_CODE = "CALISAN_KAYDI_KAPALI";

export const HealthResponse = z.object({
  durum: z.enum(["ok", "bozuk"]),
  veritabani: z.boolean(),
  surum: z.string(),
  /** Kurulu commit (deploy/kur.sh yazar, GTTS_SURUM); geliştirmede null. */
  commit: z.string().nullable(),
});
export type HealthResponse = z.infer<typeof HealthResponse>;
