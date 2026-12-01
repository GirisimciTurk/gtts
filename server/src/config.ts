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
  /** Günlük hesaplama işi bu süreçte çalışsın mı (birden çok örnekte advisory lock ile tek çalışır). */
  JOBS_ENABLED: z
    .enum(["true", "false"])
    .default("true")
    .transform((v) => v === "true"),
  JOB_INTERVAL_SEC: z.coerce.number().int().min(30).default(300),
}).refine((e) => !e.CRM_JWKS_URL || e.CRM_ISSUER, {
  message: "CRM_JWKS_URL verildiyse CRM_ISSUER da verilmeli",
  path: ["CRM_ISSUER"],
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
