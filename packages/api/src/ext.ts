/**
 * Dış sistemler: API istemcileri ve rapor çekme. Şartname v2 → API uç noktaları → Dış sistemler.
 *
 * Her dış sistem için ayrı bir istemci tanımlanır: erişebileceği birimler (ve alt birimleri),
 * alabileceği rapor türleri ve kişi bazında veri alıp alamayacağı (varsayılan: yalnızca toplamlar).
 * İstemcileri yalnızca genel müdür (kök birimin yöneticisi ya da vekili) tanımlar.
 */
import { z } from "zod";
import { MeetingLoadResponse, TIME_BY_DIMENSIONS, TimeByResponse } from "./reports.js";

export const EXT_REPORT_TYPES = ["mesai", "zaman", "toplanti", "izin"] as const;
export const ExtReportType = z.enum(EXT_REPORT_TYPES);
export type ExtReportType = z.infer<typeof ExtReportType>;

export const ApiClient = z.object({
  id: z.uuid(),
  ad: z.string(),
  /** Anahtarın ilk karakterleri (tanımak için). */
  anahtar_onek: z.string(),
  birimler: z.array(z.object({ id: z.uuid(), ad: z.string().nullable() })),
  rapor_turleri: z.array(ExtReportType),
  kisi_bazinda: z.boolean(),
  aktif: z.boolean(),
  olusturma: z.iso.datetime({ offset: true }),
  iptal_zamani: z.iso.datetime({ offset: true }).nullable(),
  son_kullanim: z.iso.datetime({ offset: true }).nullable(),
});
export type ApiClient = z.infer<typeof ApiClient>;

export const ApiClientList = z.object({ istemciler: z.array(ApiClient) });

export const CreateApiClient = z.object({
  ad: z.string().trim().min(1).max(100),
  birimler: z.array(z.uuid()).min(1).max(50),
  rapor_turleri: z.array(ExtReportType).min(1),
  kisi_bazinda: z.boolean().default(false),
});

/** Anahtarlar yalnızca bu yanıtta bir kez gösterilir; sunucu API anahtarının yalnızca özetini saklar. */
export const CreatedApiClient = ApiClient.extend({
  /** İstek başlığı: `Authorization: Bearer <api_anahtari>`. */
  api_anahtari: z.string(),
  /** Zamanlanmış gönderimlerin HMAC-SHA256 imza anahtarı. */
  imza_anahtari: z.string(),
});

export const ApiClientParams = z.object({ id: z.uuid() });

export const ExtReportParams = z.object({ tur: ExtReportType });
export const ExtReportQuery = z.object({
  from: z.iso.date(),
  to: z.iso.date(),
  /** İstemcinin birimlerinden biri ya da onların alt birimi. */
  birim: z.uuid().optional(),
  /** Yalnızca `zaman` raporu için kırılım. */
  boyut: z.enum(TIME_BY_DIMENSIONS).default("musteri"),
  format: z.enum(["json", "csv"]).default("json"),
});
export type ExtReportQuery = z.infer<typeof ExtReportQuery>;

const Person = z.object({
  employee_id: z.uuid(),
  crm_personel_id: z.string(),
  ad_soyad: z.string().nullable(),
  /** Aralıktaki son günün birimi. */
  birim_id: z.uuid(),
});

const WorkTotals = z.object({
  /** Gelinen (geliş kaydı olan) gün. */
  calisilan_gun: z.number().int(),
  net_calisma_sn: z.number().int(),
  beklenen_sn: z.number().int(),
  tatil_calismasi_sn: z.number().int(),
});

/** Mesai raporu: kapanmış günlerin özetlerinden, günün birimine göre. */
export const WorkHoursReport = z.object({
  from: z.iso.date(),
  to: z.iso.date(),
  birimler: z.array(WorkTotals.extend({ id: z.uuid(), ad: z.string(), kisi_sayisi: z.number().int() })),
  /** Yalnızca kişi bazında veri alabilen istemcilere; diğerlerine boş. */
  kisiler: z.array(Person.extend(WorkTotals.shape)),
  toplam: WorkTotals.extend({ kisi_sayisi: z.number().int() }),
});
export type WorkHoursReport = z.infer<typeof WorkHoursReport>;

/**
 * İzin raporu: izinli gün sayısı (yıllık izin, mazeret ve raporlu gün ayrılmadan; yarım gün 0,5).
 * İzin türü verilmez: raporlu gün yöneticilere de yalnızca "izinli" görünür.
 */
export const LeaveReport = z.object({
  from: z.iso.date(),
  to: z.iso.date(),
  birimler: z.array(z.object({ id: z.uuid(), ad: z.string(), kisi_sayisi: z.number().int(), izinli_kisi: z.number().int(), izinli_gun: z.number() })),
  kisiler: z.array(Person.extend({ izinli_gun: z.number() })),
  toplam: z.object({ kisi_sayisi: z.number().int(), izinli_kisi: z.number().int(), izinli_gun: z.number() }),
});
export type LeaveReport = z.infer<typeof LeaveReport>;

export const ExtReportResponse = z.discriminatedUnion("tur", [
  z.object({ tur: z.literal("mesai"), kisi_bazinda: z.boolean(), veri: WorkHoursReport }),
  z.object({ tur: z.literal("izin"), kisi_bazinda: z.boolean(), veri: LeaveReport }),
  z.object({ tur: z.literal("zaman"), kisi_bazinda: z.boolean(), veri: TimeByResponse }),
  z.object({ tur: z.literal("toplanti"), kisi_bazinda: z.boolean(), veri: MeetingLoadResponse }),
]);
export type ExtReportResponse = z.infer<typeof ExtReportResponse>;

/**
 * Zamanlanmış dağıtım. Dönem kapandıktan sonra (ertesi gün 12:00 UTC; bütün ofislerin günü kapanmış
 * olur) rapor hedef adrese POST edilir. Gövde HMAC-SHA256 ile imzalanır:
 * `X-GTTS-Signature: sha256=<hex(HMAC(imza_anahtari, X-GTTS-Timestamp + "." + gövde))>`.
 * Başarısız gönderim 15 dk, 1 sa, 4 sa ve 16 sa sonra yeniden denenir; beşinci başarısızlıktan sonra
 * o dönemden vazgeçilir ve sıradaki döneme geçilir.
 */
export const DELIVERY_FREQUENCIES = ["GUNLUK", "HAFTALIK", "AYLIK"] as const;

export const CreateReportSubscription = z.object({
  rapor_turu: ExtReportType,
  /** Günlük: dünü; haftalık: geçen Pazartesi–Pazar haftasını; aylık: geçen ayı gönderir. */
  siklik: z.enum(DELIVERY_FREQUENCIES),
  hedef_url: z.url().max(2000),
  format: z.enum(["json", "csv"]).default("json"),
  birim: z.uuid().optional(),
  boyut: z.enum(TIME_BY_DIMENSIONS).optional(),
  /** CSV başlıklarının dili. */
  dil: z.enum(["tr", "en"]).default("tr"),
});

export const ReportSubscription = z.object({
  id: z.uuid(),
  rapor_turu: ExtReportType,
  siklik: z.enum(DELIVERY_FREQUENCIES),
  hedef_url: z.string(),
  format: z.enum(["json", "csv"]),
  birim: z.uuid().nullable(),
  boyut: z.enum(TIME_BY_DIMENSIONS).nullable(),
  dil: z.enum(["tr", "en"]),
  aktif: z.boolean(),
  olusturma: z.iso.datetime({ offset: true }),
  /** Sıradaki gönderilecek dönem. */
  sonraki_donem: z.object({ from: z.iso.date(), to: z.iso.date() }),
});
export type ReportSubscription = z.infer<typeof ReportSubscription>;

export const ReportSubscriptionList = z.object({ abonelikler: z.array(ReportSubscription) });
export const ReportSubscriptionParams = z.object({ id: z.uuid() });

export const ReportDelivery = z.object({
  id: z.uuid(),
  donem: z.object({ from: z.iso.date(), to: z.iso.date() }),
  /** Bu dönem için kaçıncı deneme (1'den). */
  deneme: z.number().int(),
  zaman: z.iso.datetime({ offset: true }),
  durum: z.enum(["BASARILI", "HATA"]),
  /** Hedefin yanıt kodu; bağlantı kurulamadıysa null. */
  http_kodu: z.number().int().nullable(),
  hata: z.string().nullable(),
  /** true: bu dönem için yeniden denenmeyecek. */
  son_deneme: z.boolean(),
  sure_ms: z.number().int(),
  bayt: z.number().int(),
});
export type ReportDelivery = z.infer<typeof ReportDelivery>;
export const ReportDeliveryList = z.object({ gonderimler: z.array(ReportDelivery) });

/** JSON gönderiminin gövdesi. */
export const ReportDeliveryPayload = z.object({
  abonelik_id: z.uuid(),
  gonderim_id: z.uuid(),
  donem: z.object({ from: z.iso.date(), to: z.iso.date() }),
  rapor: ExtReportResponse,
});
