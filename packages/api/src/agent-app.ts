import { z } from "zod";
import { DayStatus } from "./crm.js";

/**
 * Ajan uygulamasının (tepsi penceresi) geçmiş ve toplantı sekmeleri. Ajan yalnızca cihaz sahibinin
 * kendi verisini okur; toplantıda düzenleyen ve katılımcılar birbirini görür.
 */

const Timestamp = z.iso.datetime({ offset: true });

// ───────────── Geçmiş ─────────────

/** GET /agent/history?ay=2026-12 — bir ayın günleri (bugüne kadar) ve ay toplamı. */
export const AgentHistoryQuery = z.object({ ay: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, "YYYY-AA") });

export const HistoryDay = z.object({
  tarih: z.iso.date(),
  gun_durumu: DayStatus,
  /** Mesainin beklenen başlangıcı (çalışma beklenmiyorsa null). */
  beklenen_baslangic: Timestamp.nullable(),
  gelis: Timestamp.nullable(),
  cikis: Timestamp.nullable(),
  tahmini_cikis: z.boolean(),
  devam_ediyor: z.boolean(),
  net_calisma_sn: z.number().int(),
  beklenen_sn: z.number().int(),
  /** Geç gelme (10 dk toleransı aşınca): beklenen başlangıçtan bu yana dakika; geç değilse null. */
  gec_dk: z.number().int().nullable(),
  /** Erken çıkma (10 dk toleransı aşınca): beklenen bitişe kalan dakika; değilse null. */
  erken_dk: z.number().int().nullable(),
  /** Çalışma beklenen, kapanmış ve hiç gelinmemiş gün. */
  devamsiz: z.boolean(),
  /** O günün en son mesai düzeltme talebi (geliş/çıkış); onaylandıysa yukarıdaki değerler onu esas alır. */
  duzeltme: z
    .object({
      id: z.uuid(),
      durum: z.enum(["BEKLIYOR", "ONAYLANDI", "REDDEDILDI"]),
      gelis: Timestamp.nullable(),
      cikis: Timestamp.nullable(),
      gerekce: z.string(),
      karar_gerekcesi: z.string().nullable(),
    })
    .nullable(),
});
export type HistoryDay = z.infer<typeof HistoryDay>;

export const HistoryTotals = z.object({
  /** Çalışma beklenen gün sayısı (bugüne kadar). */
  is_gunu: z.number().int(),
  gelinen_gun: z.number().int(),
  gec_gun: z.number().int(),
  toplam_gec_dk: z.number().int(),
  erken_gun: z.number().int(),
  devamsiz_gun: z.number().int(),
  /** İzinli, raporlu ya da tatil olan gün sayısı (tam ve yarım gün). */
  izinli_gun: z.number().int(),
  net_calisma_sn: z.number().int(),
  beklenen_sn: z.number().int(),
});

export const AgentHistoryResponse = z.object({
  ay: z.string(),
  gunler: z.array(HistoryDay),
  toplam: HistoryTotals,
});
export type AgentHistoryResponse = z.infer<typeof AgentHistoryResponse>;

// ───────────── Planlı toplantılar ─────────────

export const MEETING_ANSWERS = ["BEKLIYOR", "KATILIYOR", "KATILMIYOR"] as const;
export const MeetingAnswer = z.enum(MEETING_ANSWERS);

const MeetingPerson = z.object({ employee_id: z.uuid(), ad_soyad: z.string().nullable() });

export const PlannedMeeting = z.object({
  id: z.uuid(),
  /** Başlık yalnızca düzenleyen ve katılımcılara görünür; isteğe bağlı. */
  baslik: z.string().nullable(),
  baslangic: Timestamp,
  bitis: Timestamp,
  duzenleyen: MeetingPerson,
  ben_duzenleyen: z.boolean(),
  /** Benim yanıtım (düzenleyen için her zaman KATILIYOR). */
  yanitim: MeetingAnswer,
  katilimcilar: z.array(MeetingPerson.extend({ yanit: MeetingAnswer })),
  iptal: z.boolean(),
});
export type PlannedMeeting = z.infer<typeof PlannedMeeting>;

/** GET /agent/meetings — düzenlediğim ya da davet edildiğim toplantılar; varsayılan bugünden 30 gün. */
export const AgentMeetingsQuery = z.object({
  baslangic: z.iso.date().optional(),
  bitis: z.iso.date().optional(),
});
export const AgentMeetingsResponse = z.object({ toplantilar: z.array(PlannedMeeting) });

/** POST /agent/meetings — ileri tarihli toplantı (en fazla 8 saat, 90 gün içinde, 1–50 katılımcı). */
export const MeetingCreate = z
  .object({
    baslik: z.string().trim().min(1).max(200).nullable().default(null),
    baslangic: Timestamp,
    bitis: Timestamp,
    katilimcilar: z.array(z.uuid()).min(1).max(50),
  })
  .refine((m) => new Date(m.bitis) > new Date(m.baslangic), { message: "Bitiş başlangıçtan sonra olmalı", path: ["bitis"] })
  .refine((m) => new Date(m.bitis).getTime() - new Date(m.baslangic).getTime() <= 8 * 3600 * 1000, {
    message: "Toplantı en fazla 8 saat sürebilir",
    path: ["bitis"],
  });
export type MeetingCreate = z.infer<typeof MeetingCreate>;

export const MeetingParams = z.object({ id: z.uuid() });
/** POST /agent/meetings/{id}/answer — davete yanıt (toplantı başlamadan). */
export const MeetingAnswerRequest = z.object({ yanit: z.enum(["KATILIYOR", "KATILMIYOR"]) });

// ───────────── Mesai düzeltmesi ─────────────

/**
 * POST /agent/corrections — kendi günüm için geliş ve/veya çıkış düzeltmesi (MESAI). Talep yöneticiye
 * gider; onaylanınca gün yeniden hesaplanır, ham veri değişmez.
 */
export const AgentCorrectionCreate = z
  .object({
    tarih: z.iso.date(),
    gelis: Timestamp.nullable().default(null),
    cikis: Timestamp.nullable().default(null),
    gerekce: z.string().trim().min(1).max(1000),
  })
  .refine((m) => m.gelis !== null || m.cikis !== null, { message: "Geliş ya da çıkış verilmeli", path: ["gelis"] });

// ───────────── Ayarlar (görüntüleme tercihleri) ─────────────

export const LANGUAGES = ["tr", "en"] as const;
/** Pencerede sunulan bölge biçimleri (tarih, saat ve sayı biçimi). */
export const REGIONS = ["tr-TR", "en-US", "en-GB", "de-DE", "fr-FR", "nl-NL", "es-ES"] as const;
export const CURRENCIES = ["TRY", "USD", "EUR", "GBP", "CHF"] as const;

export const Preferences = z.object({
  dil: z.enum(LANGUAGES),
  bolge: z.enum(REGIONS),
  saat_sistemi: z.union([z.literal(12), z.literal(24)]),
  para_birimi: z.enum(CURRENCIES),
  /** 0 Pazar, 1 Pazartesi. */
  hafta_baslangici: z.union([z.literal(0), z.literal(1)]),
});
export type Preferences = z.infer<typeof Preferences>;

/** GET /agent/preferences — tercihler (kayıt yoksa ülkeden varsayılan) ve CRM'den gelen, değiştirilemeyen bilgiler. */
export const PreferencesResponse = z.object({
  tercihler: Preferences,
  /** Kaydedilmiş mi (false: ülkeden türetilen varsayılan). */
  kayitli: z.boolean(),
  crm: z.object({
    ulke: z.string(),
    saat_dilimi: z.string(),
    ofis: z.string().nullable(),
    /**
     * Personel kartındaki mesai (İK belirler): saatler (SS:DD, yoksa null), çalışma günleri (1 Pazartesi …
     * 7 Pazar), esnek mesai ve bugünkü günlük mola hakkı (dk; kişi ya da birim ayarı yoksa null).
     */
    mesai: z.object({
      baslangic: z.string().nullable(),
      bitis: z.string().nullable(),
      gunler: z.array(z.number().int()),
      esnek: z.boolean(),
      mola_dk: z.number().int().nullable(),
    }),
  }),
});
