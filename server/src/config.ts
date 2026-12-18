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
  /**
   * Zamanlanmış rapor gönderiminde özel ağ adreslerine (10/8, 192.168/16, loopback…) ve düz http'ye
   * izin verilsin mi. Varsayılan hayır: bir API istemcisi iç ağdaki servisleri hedef gösteremez.
   */
  REPORT_DELIVERY_ALLOW_PRIVATE: z
    .enum(["true", "false"])
    .default("false")
    .transform((v) => v === "true"),
  /**
   * RFC 3161 zaman damgası sunucusu: günlük mühürün kökü her gün damgalanır (src/evidence). Hukuki
   * geçerlilik için yetkili elektronik sertifika hizmet sağlayıcısının (ör. Kamu SM) adresi verilmelidir.
   * Verilmezse mühürler damgasız kalır; adres sonradan verilince geçmiş mühürler de damgalanır.
   */
  TSA_URL: z.string().url().optional(),
  /**
   * Çalışanın web hesabının adresi (şirketin CRM'i; deneme ortamında https://<alan>/deneme-crm/panel/).
   * Masaüstü penceresinin kısayollarında "Web hesabım" bağlantısı olur; verilmezse bağlantı gösterilmez.
   */
  WEB_PANEL_URL: z.string().url().refine((u) => u.startsWith("https://"), "https:// ile başlamalı").optional(),
  /** TSA'nın kök sertifikaları (PEM): mühür doğrulamasında damganın zinciri de denetlenir. */
  TSA_CA_FILE: z.string().min(1).optional(),
  /** Cihaz CA'sı (PEM). Üçü de verilmezse ajan uç noktaları 503 döner. */
  DEVICE_CA_CERT_FILE: z.string().min(1).optional(),
  DEVICE_CA_KEY_FILE: z.string().min(1).optional(),
  /** Ters vekilin doğrulanmış istemci sertifikasını (base64 DER) ilettiği başlık. */
  CLIENT_CERT_HEADER: z
    .string()
    .min(1)
    .transform((v) => v.toLowerCase())
    .optional(),
  /** Ek deposu: s3 (üretim; nesne kilidi açık kova) ya da fs (geliştirme). Verilmezse ek uç noktaları 503 döner. */
  ATTACHMENT_STORE: z.enum(["s3", "fs"]).optional(),
  ATTACHMENT_DIR: z.string().min(1).optional(),
  S3_ENDPOINT: z.string().url().optional(),
  S3_REGION: z.string().min(1).default("us-east-1"),
  S3_BUCKET: z.string().min(1).optional(),
  S3_ACCESS_KEY_FILE: z.string().min(1).optional(),
  S3_SECRET_KEY_FILE: z.string().min(1).optional(),
  /** Paket deposu (Caddy /depo/ olarak sunar): windows/surum.json varsa Windows ajanı kendini günceller. */
  AGENT_UPDATE_DIR: z.string().min(1).optional(),
  /** Virüs taraması: clamav (varsayılan) ya da yok (yalnızca geliştirme). */
  ATTACHMENT_SCAN: z.enum(["clamav", "yok"]).default("clamav"),
  CLAMAV_HOST: z.string().min(1).default("clamav"),
  CLAMAV_PORT: z.coerce.number().int().positive().default(3310),
  /** Sağlık raporu ekleri için ayrı anahtar: 32 bayt, base64 (dosyada). Yoksa rapor eki yüklenemez. */
  SPECIAL_KEY_FILE: z.string().min(1).optional(),
  /** Bildirimlerin günlük özet e-postası: şirketin SMTP sunucusu. Verilmezse e-posta gönderilmez. */
  SMTP_HOST: z.string().min(1).optional(),
  SMTP_PORT: z.coerce.number().int().positive().default(587),
  /** starttls (587), tls (465) ya da yok (yalnızca geliştirme). */
  SMTP_TLS: z.enum(["starttls", "tls", "yok"]).default("starttls"),
  SMTP_USER: z.string().min(1).optional(),
  SMTP_PASSWORD_FILE: z.string().min(1).optional(),
  /** Gönderen, ör. "SyncHUB <gtts@sirket.com>". */
  SMTP_FROM: z.string().min(1).optional(),
  /** Ek deposuna ayrılan alan (GB); kullanım %80'i geçince sistem yöneticisine alarm gider. */
  ATTACHMENT_QUOTA_GB: z.coerce.number().positive().default(200),
  /**
   * Sistem alarmlarının (ofis sessizliği, depo doluluğu, yedek) gideceği e-posta adresleri, virgülle. SMTP de
   * tanımlı olmalı; verilmezse alarmlar yalnızca GET /admin/health'te ve günlükte görünür.
   */
  ALARM_EMAIL: z
    .string()
    .optional()
    .transform((v) => (v ?? "").split(",").map((s) => s.trim()).filter(Boolean))
    .pipe(z.array(z.email())),
  /**
   * Günlük yedek servisi kurulu mu (compose'daki backup servisi). true ise 26 saat başarılı yedek
   * alınmazsa YEDEK alarmı açılır.
   */
  BACKUP_EXPECTED: z
    .enum(["true", "false"])
    .default("false")
    .transform((v) => v === "true"),
  /** EKYP webhook'unun HMAC paylaşılan anahtarı (dosyada). Verilmezse /hooks/ekyp 503 döner. */
  EKYP_HOOK_SECRET_FILE: z.string().min(1).optional(),
  /**
   * EKYP API base (e.g. https://api.ekyp.tr): verimx7 task sync events are sent to {EKYP_API_URL}/v1/hooks/synchub/gorev,
   * signed with the EKYP_HOOK_SECRET_FILE secret. Without either one nothing is sent.
   */
  EKYP_API_URL: z.string().url().optional(),
})
  .refine((e) => !e.CRM_JWKS_URL || e.CRM_ISSUER, {
    message: "CRM_JWKS_URL verildiyse CRM_ISSUER da verilmeli",
    path: ["CRM_ISSUER"],
  })
  .refine((e) => e.ATTACHMENT_STORE !== "fs" || e.ATTACHMENT_DIR, { message: "ATTACHMENT_STORE=fs için ATTACHMENT_DIR gerekli", path: ["ATTACHMENT_DIR"] })
  .refine((e) => e.ATTACHMENT_STORE !== "s3" || (e.S3_ENDPOINT && e.S3_BUCKET && e.S3_ACCESS_KEY_FILE && e.S3_SECRET_KEY_FILE), {
    message: "ATTACHMENT_STORE=s3 için S3_ENDPOINT, S3_BUCKET, S3_ACCESS_KEY_FILE ve S3_SECRET_KEY_FILE gerekli",
    path: ["S3_ENDPOINT"],
  })
  .refine((e) => !e.SMTP_HOST || e.SMTP_FROM, { message: "SMTP_HOST verildiyse SMTP_FROM da verilmeli", path: ["SMTP_FROM"] })
  .refine((e) => !e.DEVICE_CA_CERT_FILE === !e.DEVICE_CA_KEY_FILE, {
    message: "DEVICE_CA_CERT_FILE ve DEVICE_CA_KEY_FILE birlikte verilmeli",
    path: ["DEVICE_CA_KEY_FILE"],
  });

export type Config = z.infer<typeof Env>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  // Boş değer verilmemiş sayılır: compose dosyası `${CRM_JWKS_URL:-}` gibi ayarlanmamış değişkenleri boş geçirir.
  const set = Object.fromEntries(Object.entries(env).filter(([, v]) => v !== undefined && v !== ""));
  const parsed = Env.safeParse(set);
  if (!parsed.success) {
    const fields = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    throw new Error(`Geçersiz ortam değişkenleri: ${fields}`);
  }
  return parsed.data;
}
