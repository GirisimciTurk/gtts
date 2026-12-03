import { z } from "zod";
import { BusinessDate } from "./crm.js";

/**
 * EKYP toplantı webhook'u (POST /hooks/ekyp) ve ajanın EKYP toplantıları ekranı.
 * Şartname v2 → Toplantılar → EKYP'den otomatik aktarım; Eşleme kuralları.
 */

const Timestamp = z.iso.datetime({ offset: true });

export const EKYP_EVENT_TYPES = ["OLUSTURULDU", "DEGISTI", "IPTAL"] as const;
export const EKYP_ANSWERS = ["KATILIYOR", "KATILMIYOR", "BEKLIYOR"] as const;

/**
 * EKYP'nin gönderdiği olay: toplantının son hâli. İmza: `X-EKYP-Timestamp` (Unix saniye) ve
 * `X-EKYP-Signature: sha256=<hex>`, HMAC-SHA256(paylaşılan anahtar, `<zaman>.<ham gövde>`).
 * Zaman damgası 5 dakikadan eski ya da ileri olamaz. Başlık, açıklama ve ekler gönderilse de alınmaz.
 */
export const EkypHookRequest = z.object({
  /** Olayın kimliği; aynı olay yeniden gönderilirse bir kez işlenir. */
  olay_id: z.uuid(),
  tur: z.enum(EKYP_EVENT_TYPES),
  /** Değişikliğin EKYP'deki zamanı; daha eski bir değişiklik yenisinin üzerine yazılmaz. */
  degisiklik_zamani: Timestamp,
  toplanti: z.object({
    /** EKYP'deki toplantı kimliği. */
    id: z.string().min(1).max(200),
    /** Tekrarlayan toplantının serisi: etiket serinin sonraki toplantılarına aktarılır. */
    seri_id: z.string().min(1).max(200).nullish(),
    baslangic: Timestamp,
    /** En fazla 24 saat. */
    bitis: Timestamp,
    /** Düzenleyenin şirket e-postası; düzenleyen şirket dışındansa gönderilmez. */
    duzenleyen: z.email().max(320).nullish(),
    /**
     * Katılımcıların şirket e-postaları; şirket dışı adresler gönderilse de yalnızca katılımcı sayısına
     * girer. KATILMIYOR diyenin kaydına yazılmaz.
     */
    katilimcilar: z
      .array(z.object({ eposta: z.email().max(320), yanit: z.enum(EKYP_ANSWERS).default("BEKLIYOR") }))
      .max(500),
    /** Toplam katılımcı sayısı (şirket dışı dahil, düzenleyenle); yoksa gönderilen adreslerden sayılır. */
    katilimci_sayisi: z.number().int().min(0).max(100_000).optional(),
    cevrimici: z.boolean().optional(),
  }),
});
export type EkypHookRequest = z.infer<typeof EkypHookRequest>;

export const EkypHookResponse = z.object({
  /** ISLENDI; YINELENEN: bu olay daha önce işlendi; ESKI: daha yeni bir değişiklik zaten alınmıştı. */
  durum: z.enum(["ISLENDI", "YINELENEN", "ESKI"]),
  /** Kaydına toplantı yazılan çalışan sayısı. */
  eslesen: z.number().int(),
  /** Şirketteki aktif bir çalışanla eşleşmeyen adres sayısı. */
  eslesmeyen: z.number().int(),
});

/** GET /agent/meetings/ekyp — EKYP'den gelen toplantılarım (varsayılan son 7 gün ve sonraki 30 gün). */
export const AgentEkypMeetingsQuery = z.object({
  baslangic: BusinessDate.optional(),
  bitis: BusinessDate.optional(),
});

export const AgentEkypMeeting = z.object({
  /** Takvim kaydının kimliği (etiketlemede kullanılır). */
  id: z.uuid(),
  baslangic: Timestamp,
  bitis: Timestamp,
  katilimci_sayisi: z.number().int().nullable(),
  cevrimici: z.boolean().nullable(),
  /** Tekrarlayan bir serinin parçası mı (etiket sonraki toplantılara da aktarılır). */
  seri: z.boolean(),
  proje: z.object({ id: z.uuid(), ad: z.string() }).nullable(),
  crm_musteri_id: z.string().nullable(),
});

export const AgentEkypMeetingsResponse = z.object({
  toplantilar: z.array(AgentEkypMeeting),
  /** Etiket olarak seçilebilen projeler: çalışanın bugünkü ekiplerinin aktif projeleri. */
  projeler: z.array(z.object({ id: z.uuid(), ad: z.string() })),
});

/** PUT /agent/meetings/ekyp/{id}/label — proje ya da müşteri etiketi; null etiketi kaldırır. */
export const AgentMeetingLabel = z.object({
  proje_id: z.uuid().nullable(),
  crm_musteri_id: z.string().trim().min(1).max(100).nullable(),
});
export const AgentMeetingLabelParams = z.object({ id: z.uuid() });
export const AgentMeetingLabelResponse = z.object({
  /** Etiketi değişen toplantı sayısı (seri için sonraki toplantılar dahil). */
  guncellenen: z.number().int(),
});
