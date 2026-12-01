import { z } from "zod";

/**
 * Ajanın gönderdiği olay türleri (şartname v2 → Masaüstü ajanı → Toplanan olaylar).
 * Zamanlayıcı, toplantı ve sınıflandırma olayları burada değil, kendi uç noktalarındadır.
 */
export const AGENT_EVENT_TYPES = [
  "LOGON",
  "LOGOFF",
  "LOCK",
  "UNLOCK",
  "SLEEP",
  "WAKE",
  "IDLE_START",
  "IDLE_END",
  "HEARTBEAT",
  "AGENT_STOP",
] as const;
export const AgentEventType = z.enum(AGENT_EVENT_TYPES);
export type AgentEventType = z.infer<typeof AgentEventType>;

/** ISO 8601, saat dilimi ofsetli zaman damgası (ör. 2026-12-01T08:47:12+03:00). */
const Timestamp = z.iso.datetime({ offset: true });

export const AgentEvent = z.object({
  /** İstemcinin ürettiği kimlik; tekrar gönderimde çift kaydı önler. */
  event_uuid: z.uuid(),
  tip: AgentEventType,
  cihaz_zamani: Timestamp,
});
export type AgentEvent = z.infer<typeof AgentEvent>;

/** Varsayılan ağ geçidinin MAC adresi (ofis doğrulaması). Wi-Fi BSSID gönderilmez. */
const MacAddress = z
  .string()
  .regex(/^([0-9a-f]{2}:){5}[0-9a-f]{2}$/i, "MAC adresi aa:bb:cc:dd:ee:ff biçiminde olmalı");

export const AGENT_EVENTS_MAX_BATCH = 500;

export const AgentEventsRequest = z.object({
  device_id: z.uuid(),
  /** Gönderim anında cihazın saati; saat sapması bununla ölçülür. */
  gonderim_zamani: Timestamp,
  /** Kişisel cihazda mesai dışında gönderilmez. */
  ag_gecidi_mac: MacAddress.optional(),
  events: z.array(AgentEvent).min(1).max(AGENT_EVENTS_MAX_BATCH),
});
export type AgentEventsRequest = z.infer<typeof AgentEventsRequest>;

export const ClassifyInterval = z.object({
  baslangic: Timestamp,
  bitis: Timestamp,
});

export const AgentEventsResponse = z.object({
  /** Yeni kaydedilen olay sayısı. */
  kabul: z.number().int().nonnegative(),
  /** Daha önce alınmış (tekrar gönderilmiş) olay sayısı. */
  tekrar: z.number().int().nonnegative(),
  /** Gönderimdeki cihaz saati sunucudan 2 dakikadan fazla sapmış mı. */
  saat_sapmasi: z.boolean(),
  /** Ajanın mola penceresi açması gereken aralıklar. */
  siniflandir: z.array(ClassifyInterval),
});
export type AgentEventsResponse = z.infer<typeof AgentEventsResponse>;

/** Saat sapması eşiği (ms): 2 dakika. */
export const CLOCK_SKEW_THRESHOLD_MS = 2 * 60 * 1000;

export const DEVICE_PLATFORMS = ["windows", "macos", "linux"] as const;
export const DEVICE_OWNERSHIP = ["SIRKET", "KISISEL"] as const;

/**
 * POST /agent/register — cihaz akışıyla giriş yapan ajanın cihazını kaydeder.
 * Ajan anahtar çiftini kendisi üretir (ECDSA P-256) ve yalnızca CSR gönderir.
 */
export const AgentRegisterRequest = z.object({
  /** PEM biçiminde PKCS#10 sertifika isteği. */
  csr: z.string().min(100).max(8000),
  platform: z.enum(DEVICE_PLATFORMS),
  /** Şirket cihazı ya da çalışanın kişisel cihazı (kişisel cihaz modu). */
  sahiplik: z.enum(DEVICE_OWNERSHIP),
  /** Bilgisayar adı; yalnızca yönetim ekranında cihazı tanımak için. */
  cihaz_adi: z.string().min(1).max(100).optional(),
});
export type AgentRegisterRequest = z.infer<typeof AgentRegisterRequest>;

export const AgentRegisterResponse = z.object({
  device_id: z.uuid(),
  /** PEM biçiminde cihaz sertifikası (istemci kimlik doğrulaması için). */
  sertifika: z.string(),
  /** Cihaz CA'sının sertifikası. */
  ca_sertifikasi: z.string(),
  gecerlilik_bitis: Timestamp,
  /** Cihazın bağlandığı ofis (personel kartından); yoksa null. */
  ofis_id: z.number().int().nullable(),
});
export type AgentRegisterResponse = z.infer<typeof AgentRegisterResponse>;
