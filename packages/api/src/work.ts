import { z } from "zod";
import { DecisionRequest } from "./approvals.js";
import { ParaBirimi, SabitUcret, StoryPoint } from "./tasks.js";

/**
 * SynergyHub iş katmanı: serbest uzmanın haftalık iş beyanı ve Açık Görev Pazarı (Bounty Board).
 *
 * "Kart yoksa ödeme yok": serbest uzman çalıştığı süreyi ve teslim ettiği işi yalnızca kendisine atanmış bir
 * görev kartına beyan eder. İzleme yoktur, beyan esastır (hukuk/vergi risk analizi: saat zorunluluğu ve
 * gizli izleme serbest çalışanı işçi yapar). Beyanlar hafta hafta taslakta toplanır; hafta gönderilince ilgili
 * Pod Liderinin onay kuyruğuna düşer: kişinin yönetici zinciri, Açık Görev Pazarından gelen kartta ilanı
 * yayımlayan. Onaylanan beyan hakedişe girer, değişmez.
 *
 * Teslim beyanı (işi bitirdim) fikri mülkiyet devri onayı ister; onaylanan teslim kartı tamamlar ve kartın
 * story point'ini kilitler. Bir kartın teslimi bir kez onaylanır.
 *
 * Açık Görev Pazarı: Pod Lideri acil ya da ek işi ödül, story point ve son tarihle yayımlar; serbest uzman
 * tek tıkla üstlenir, kendisine görev kartı açılır. Teslimi onaylanınca ödül hakedişe, story point
 * puanına girer ve Açık Görev Kupası verilir.
 */

const Timestamp = z.iso.datetime({ offset: true });
const Kisi = z.object({ employee_id: z.uuid(), ad_soyad: z.string().nullable(), sehir: z.string().nullable() });
const Pazartesi = z.iso.date().refine((d) => new Date(`${d}T00:00:00Z`).getUTCDay() === 1, { message: "Hafta bir pazartesi olmalı" });

/** Fikri mülkiyet devri metninin sürümü; teslim beyanında bu sürüm onaylanır. */
export const IP_DEVRI_SURUM = "IPD-2026-12";
export const IP_DEVRI_METNI =
  "Bu görev kapsamında ürettiğim kod, tasarım, metin ve diğer bütün çıktıların fikri mülkiyet haklarını, " +
  "teslimin onaylanmasıyla ve ödemenin karşılığı olarak şirkete devrediyorum. Çıktıların özgün olduğunu, " +
  "üçüncü kişilerin haklarını ihlal etmediğini ve gizlilik sözleşmesine uygun olarak paylaşıldığını beyan ederim.";

/**
 * Tam zamanlının Açık Görev teslimine yazılan fikri mülkiyet işareti: iş sözleşmesiyle üretilen işin hakları zaten
 * şirkettedir, ayrı devir metni onaylatılmaz (12 Aralık 2026, server/src/bounty-delivery.ts).
 */
export const IP_IS_SOZLESMESI = "IS-SOZLESMESI";

export const BEYAN_DURUMLARI = ["TASLAK", "BEKLIYOR", "ONAYLANDI", "REDDEDILDI"] as const;
export const BeyanDurumu = z.enum(BEYAN_DURUMLARI);

export const WorkDeclaration = z.object({
  id: z.uuid(),
  calisan: Kisi,
  gorev: z.object({
    id: z.uuid(),
    baslik: z.string(),
    story_point: StoryPoint.nullable(),
    acik_gorev_id: z.uuid().nullable(),
    /** Kartın sabit ücreti: teslim onaylanınca hakedişe girer, saat ayrıca ödenmez. */
    sabit_ucret: SabitUcret.nullable(),
  }),
  /** Çalışılan hafta (pazartesi, çalışanın saat diliminde). */
  hafta: z.iso.date(),
  /** Beyan edilen çalışma süresi (dakika); yalnızca teslim beyanında 0 olabilir. */
  dakika: z.number().int(),
  /** İş teslim edildi. */
  teslim: z.boolean(),
  not_metni: z.string(),
  /** Teslimde onaylanan fikri mülkiyet devri metninin sürümü. */
  ip_devri_surum: z.string().nullable(),
  ip_devri_zamani: Timestamp.nullable(),
  /** Onaylanan teslimde kilitlenen story point. */
  story_point: StoryPoint.nullable(),
  /** Onaylanan teslimde kilitlenen sabit ücret (hakedişe giren tutar). */
  sabit_ucret: SabitUcret.nullable(),
  durum: BeyanDurumu,
  gonderme_zamani: Timestamp.nullable(),
  karar_veren: Kisi.nullable(),
  karar_zamani: Timestamp.nullable(),
  red_gerekcesi: z.string().nullable(),
  /** İsteyen bu beyana karar verebilir. */
  karar_verebilir: z.boolean(),
});
export type WorkDeclaration = z.infer<typeof WorkDeclaration>;

/** GET /me/declarations — serbest uzmanın bir haftalık beyanı. */
export const MyDeclarationsQuery = z.object({ hafta: Pazartesi.optional() });
export const MyDeclarationsResponse = z.object({
  hafta: z.iso.date(),
  /** Kişinin saat dilimine göre bu hafta (pazartesi). */
  bu_hafta: z.iso.date(),
  /** Bu haftaya beyan yazılabilir (bu hafta ve önceki dört hafta). */
  yazilabilir: z.boolean(),
  beyanlar: z.array(WorkDeclaration),
  /** Beyan yazılabilecek kartlar: kendisine atanmış, iptal edilmemiş, teslimi onaylanmamış. */
  kartlar: z.array(
    z.object({ id: z.uuid(), baslik: z.string(), story_point: StoryPoint.nullable(), acik_gorev_id: z.uuid().nullable(), sabit_ucret: SabitUcret.nullable() }),
  ),
  ip_devri: z.object({ surum: z.string(), metin: z.string() }),
});

/** POST /me/declarations — kart ve hafta başına bir beyan: yoksa açılır, varsa değişir (taslağa döner). */
export const DeclarationUpsert = z
  .object({
    task_id: z.uuid(),
    hafta: Pazartesi,
    dakika: z.number().int().min(0).max(10080),
    teslim: z.boolean().default(false),
    not_metni: z.string().trim().max(1000).default(""),
    /** Teslimde zorunlu: onaylanan fikri mülkiyet devri metninin sürümü (IP_DEVRI_SURUM). */
    ip_devri_surum: z.string().max(40).optional(),
  })
  .refine((b) => b.dakika > 0 || b.teslim, { message: "Süre ya da teslim beyan edilmeli", path: ["dakika"] });

export const DeclarationParams = z.object({ id: z.uuid() });
export const DeclarationSubmit = z.object({ hafta: Pazartesi });
export const DeclarationSubmitResponse = z.object({ gonderilen: z.number().int() });

/** GET /declarations — karar kuyruğu (bekleyen) ya da geçmiş kararlar. */
export const DeclarationsQuery = z.object({
  durum: z.enum(["BEKLIYOR", "KARARLI"]).default("BEKLIYOR"),
  limit: z.coerce.number().int().min(1).max(500).default(200),
});
export const DeclarationsResponse = z.object({ beyanlar: z.array(WorkDeclaration) });

export const DeclarationDecision = DecisionRequest;
/** POST /declarations/approve — birden çok beyanı onaylar (ör. bir kişinin haftası). */
export const DeclarationsApprove = z.object({ ids: z.array(z.uuid()).min(1).max(200) });
export const DeclarationsApproveResponse = z.object({ onaylanan: z.number().int() });

// ───────────── Açık Görev Pazarı ─────────────

export const ACIK_GOREV_DURUMLARI = ["ACIK", "ALINDI", "TESLIM_BEKLIYOR", "TAMAMLANDI", "IPTAL"] as const;

export const Bounty = z.object({
  id: z.uuid(),
  baslik: z.string(),
  aciklama: z.string(),
  story_point: StoryPoint,
  /** Ek ücret (ödül). */
  odul: z.number(),
  para_birimi: ParaBirimi,
  son_tarih: z.iso.date().nullable(),
  yayimlayan: Kisi,
  zaman: Timestamp,
  /** Üstlenen kişi (serbest uzman ya da tam zamanlı); imha edilen kişide null. */
  alan: Kisi.nullable(),
  alinma_zamani: Timestamp.nullable(),
  /** Üstlenilince açılan görev kartı. */
  task_id: z.uuid().nullable(),
  durum: z.enum(ACIK_GOREV_DURUMLARI),
  /** İsteyen bu ilanı yayımladı (iptal edebilir, teslime karar verir). */
  yayimladim: z.boolean(),
  /** İsteyen bu işi üstlendi. */
  benim: z.boolean(),
  /** İsteyen bu işi şimdi üstlenebilir (serbest uzman ya da tam zamanlı, ilan açık, son tarih geçmemiş). */
  ustlenebilir: z.boolean(),
});
export type Bounty = z.infer<typeof Bounty>;

export const BountiesQuery = z.object({
  /** ACIK: üstlenilebilecekler; BENIM: üstlendiklerim; YAYIMLADIGIM; HEPSI. */
  liste: z.enum(["ACIK", "BENIM", "YAYIMLADIGIM", "HEPSI"]).default("ACIK"),
  limit: z.coerce.number().int().min(1).max(200).default(100),
});
export const BountiesResponse = z.object({
  ilanlar: z.array(Bounty),
  /** İsteyen ilan yayımlayabilir (Pod Lideri: bir birimin yöneticisi ya da GOREV_ATA yetkisi). */
  yayimlayabilir: z.boolean(),
});

export const BountyCreate = z.object({
  /** İstemcinin ürettiği kimlik (tekrar gönderimde çift ilan açılmaz). */
  id: z.uuid(),
  baslik: z.string().trim().min(5).max(200),
  aciklama: z.string().trim().max(4000).default(""),
  story_point: StoryPoint,
  odul: z.number().min(0).max(100000).multipleOf(0.01),
  para_birimi: ParaBirimi,
  son_tarih: z.iso.date().optional(),
});
export const BountyParams = z.object({ id: z.uuid() });
