import { z } from "zod";

const Timestamp = z.iso.datetime({ offset: true });

/**
 * Hata kaydı: uygulamanın kendi hataları kendiliğinden toplanır (çalışan bir şey yazmaz; o "Sorun bildir"dir).
 * AJAN: masaüstündeki ajan servisi; TEPSI: tepsi uygulaması; PENCERE: masaüstü pencereleri (Bugünüm, plan…);
 * PANEL: web paneli (tarayıcı); SUNUCU: Zaman Servisi (beklenmeyen 5xx, arka plan işleri).
 */
export const ERROR_SOURCES = ["AJAN", "TEPSI", "PENCERE", "PANEL", "SUNUCU"] as const;
/** COKME: süreç çöktü (panic, yakalanmamış istisna). */
export const ERROR_LEVELS = ["UYARI", "HATA", "COKME"] as const;

const ErrorEntry = z.object({
  duzey: z.enum(ERROR_LEVELS),
  /** Hatanın çıktığı yer: Rust modülü (gtts_agent::sender), pencere adı (plan), panel sayfası. */
  bilesen: z.string().min(1).max(200),
  /** Kısa ileti; değişken ayrıntılar `ayrinti`ya. Aynı kaynak, düzey, bileşen ve ileti tek grup sayılır. */
  mesaj: z.string().min(1).max(2000),
  /** Yığın izi, hata ayrıntısı, adres gibi ek alanlar; 16 KB'tan büyükse kısaltılır. */
  ayrinti: z.record(z.string(), z.unknown()).optional(),
  /** İlk görüldüğü an (istemci saati; geçmiş 7 günden eski ya da gelecekse sunucu saati alınır). */
  zaman: Timestamp,
  /** İstemcide birleştirilen tekrar sayısı. */
  adet: z.number().int().min(1).max(1_000_000).default(1),
});

/**
 * POST /agent/errors — ajan kendi hatalarını ve tepsi ile pencerelerin hatalarını toplu gönderir (en fazla 50).
 * `surum` ve `isletim_sistemi`ni ajan ekler.
 */
export const AgentErrorsRequest = z.object({
  hatalar: z.array(ErrorEntry.extend({ kaynak: z.enum(["AJAN", "TEPSI", "PENCERE"]) })).min(1).max(50),
  surum: z.string().max(50).optional(),
  isletim_sistemi: z.string().max(200).optional(),
});
export type AgentErrorsRequest = z.infer<typeof AgentErrorsRequest>;

/** POST /me/errors — panelin tarayıcıda yakaladığı hatalar (en fazla 20). */
export const PanelErrorsRequest = z.object({ hatalar: z.array(ErrorEntry).min(1).max(20) });
export type PanelErrorsRequest = z.infer<typeof PanelErrorsRequest>;

/** `atlanan`: kaynağın günlük sınırı (300 ayrı hata) dolduğu için yazılmayan yeni hatalar. */
export const ErrorsAccepted = z.object({ kabul: z.number().int(), atlanan: z.number().int() });

export const AdminErrorsQuery = z.object({
  kaynak: z.enum(ERROR_SOURCES).optional(),
  /** ACIK: çözüldü işaretlenmemiş ya da işaretten sonra yeniden çıkmış gruplar. */
  durum: z.enum(["ACIK", "TUMU"]).default("ACIK"),
  /** Son kaç gün (en fazla 90; kayıtlar 90 gün tutulur). */
  gun: z.coerce.number().int().min(1).max(90).default(7),
});

export const ErrorGroup = z.object({
  parmak_izi: z.string(),
  kaynak: z.enum(ERROR_SOURCES),
  duzey: z.enum(ERROR_LEVELS),
  bilesen: z.string(),
  /** En son görülen ileti. */
  mesaj: z.string(),
  adet: z.number().int(),
  cihaz_sayisi: z.number().int(),
  kisi_sayisi: z.number().int(),
  ilk_zaman: Timestamp,
  son_zaman: Timestamp,
  /** Görüldüğü uygulama sürümleri (en yeni önce). */
  surumler: z.array(z.string()),
  cozuldu: z.object({ zaman: Timestamp, cozen: z.string().nullable(), not: z.string().nullable() }).nullable(),
  /** Çözüldü işaretlendikten sonra yeniden görüldü. */
  yeniden_cikti: z.boolean(),
});
export type ErrorGroup = z.infer<typeof ErrorGroup>;

export const AdminErrorsResponse = z.object({
  gruplar: z.array(ErrorGroup),
  /** Bütün kayıtlarda açık grup sayısı (filtreden bağımsız). */
  acik_grup: z.number().int(),
  /** Son 24 saatte görülen hata ve uyarı sayısı (tekrarlar dahil). */
  son_24_saat: z.number().int(),
});
export type AdminErrorsResponse = z.infer<typeof AdminErrorsResponse>;

export const ErrorFingerprintParams = z.object({ parmak_izi: z.string().regex(/^[0-9a-f]{16}$/) });

export const ErrorOccurrence = z.object({
  gun: z.iso.date(),
  ilk_zaman: Timestamp,
  son_zaman: Timestamp,
  adet: z.number().int(),
  mesaj: z.string(),
  ayrinti: z.record(z.string(), z.unknown()),
  surum: z.string().nullable(),
  platform: z.string().nullable(),
  cihaz: z.object({ id: z.uuid(), cihaz_adi: z.string().nullable(), platform: z.string() }).nullable(),
  kisi: z.object({ employee_id: z.uuid(), crm_personel_id: z.string(), ad_soyad: z.string().nullable() }).nullable(),
});
export type ErrorOccurrence = z.infer<typeof ErrorOccurrence>;

/** GET /admin/errors/:parmak_izi — grubun cihaz ve gün bazında kayıtları (en yeni önce, en fazla 200). */
export const AdminErrorDetailResponse = z.object({ grup: ErrorGroup, kayitlar: z.array(ErrorOccurrence) });
export type AdminErrorDetailResponse = z.infer<typeof AdminErrorDetailResponse>;

export const AdminErrorResolveRequest = z.object({ not: z.string().max(2000).optional() });
