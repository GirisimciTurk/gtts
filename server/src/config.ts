import { z } from "zod";

const Env = z.object({
  DATABASE_URL: z.string().url(),
  HOST: z.string().default("0.0.0.0"),
  PORT: z.coerce.number().int().positive().default(8080),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace"]).default("info"),
  /** CRM'in imza anahtarlarını yayımladığı JWKS adresi. Yoksa CRM uç noktaları 503 döner. */
  CRM_JWKS_URL: z.string().url().optional(),
  /** CRM token'larındaki `iss` değeri. */
  CRM_ISSUER: z.string().min(1).optional(),
  /** CRM token'larındaki `aud` değeri. */
  CRM_AUDIENCE: z.string().min(1).default("gtts-zaman-servisi"),
  /** CRM servis hesabının OAuth2 istemci kimliği (token'daki `azp`). */
  CRM_SYNC_CLIENT_ID: z.string().min(1).default("crm-sync"),
  /** Günlük hesaplama işi bu süreçte çalışsın mı (birden çok örnekte advisory lock ile tek çalışır). */
  JOBS_ENABLED: z
    .enum(["true", "false"])
    .default("true")
    .transform((v) => v === "true"),
  JOB_INTERVAL_SEC: z.coerce.number().int().min(30).default(300),
  /** Cihaz CA'sı (PEM). Üçü de verilmezse ajan uç noktaları 503 döner. */
  DEVICE_CA_CERT_FILE: z.string().min(1).optional(),
  DEVICE_CA_KEY_FILE: z.string().min(1).optional(),
  /** Ters vekilin doğrulanmış istemci sertifikasını (base64 DER) ilettiği başlık. */
  CLIENT_CERT_HEADER: z
    .string()
    .min(1)
    .transform((v) => v.toLowerCase())
    .optional(),
})
  .refine((e) => !e.CRM_JWKS_URL || e.CRM_ISSUER, {
    message: "CRM_JWKS_URL verildiyse CRM_ISSUER da verilmeli",
    path: ["CRM_ISSUER"],
  })
  .refine((e) => !e.DEVICE_CA_CERT_FILE === !e.DEVICE_CA_KEY_FILE, {
    message: "DEVICE_CA_CERT_FILE ve DEVICE_CA_KEY_FILE birlikte verilmeli",
    path: ["DEVICE_CA_KEY_FILE"],
  });

export type Config = z.infer<typeof Env>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = Env.safeParse(env);
  if (!parsed.success) {
    const fields = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    throw new Error(`Geçersiz ortam değişkenleri: ${fields}`);
  }
  return parsed.data;
}
