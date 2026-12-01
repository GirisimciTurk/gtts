import { z } from "zod";

/** Tüm hata yanıtlarının ortak biçimi. */
export const ErrorResponse = z.object({
  hata: z.string(),
  ayrinti: z.unknown().optional(),
});
export type ErrorResponse = z.infer<typeof ErrorResponse>;

export const HealthResponse = z.object({
  durum: z.enum(["ok", "bozuk"]),
  veritabani: z.boolean(),
  surum: z.string(),
});
export type HealthResponse = z.infer<typeof HealthResponse>;
