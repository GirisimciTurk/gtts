import { z } from "zod";
import { AgentTask } from "./agent.js";

/**
 * Sabah planı, akşam raporu ve saha bildirimi (ajan ve mobil uygulama).
 * Şartname v2 → Sabah planı ve akşam raporu; Tatiller → Saha günleri.
 */

const Timestamp = z.iso.datetime({ offset: true });
const Range = z.object({ baslangic: Timestamp, bitis: Timestamp });

/** İş günü; "bugun" çalışanın bugünkü iş günüdür (tepsi menüsü tarih bilmeden çağırır). */
export const DayParams = z.object({ tarih: z.union([z.iso.date(), z.literal("bugun")]) });

export const PLAN_ITEM_STATES = ["TAMAMLANDI", "DEVAM", "BLOKE"] as const;

/**
 * Sections of the morning plan, in display order: left over from the last plan, due today or overdue, newly assigned and
 * never planned, high priority (verimx7 priority 3 or more), everything else.
 */
export const PLAN_SECTIONS = ["DUNDEN_KALAN", "TESLIM", "YENI", "ONCELIKLI", "DIGER"] as const;

/** GET /agent/day/{tarih}/plan — "Bugün ne yapacaksın?" penceresinin içeriği. */
export const PlanResponse = z.object({
  tarih: z.iso.date(),
  /** Girilmiş plan; yoksa null. */
  plan: z
    .object({
      gorevler: z.array(z.uuid()),
      not_metni: z.string().nullable(),
      plan_zamani: Timestamp.nullable(),
    })
    .nullable(),
  /** Seçilebilecek açık görevler, bölüm sırasıyla (`bolum`); sayı sınırı yoktur. */
  aday_gorevler: z.array(
    AgentTask.extend({
      dunden_kalan: z.boolean(),
      /** Bugünün planında ve gün içinde "yapıldı" işaretlendi (Günlük işlerim); planda kalır. */
      bugun_tamamlandi: z.boolean(),
      /** Due date (verimx7); null when none. */
      son_tarih: Timestamp.nullable(),
      /** verimx7 priority 0–5 (0 unset). */
      oncelik: z.number().int(),
      /** Section of the plan window; the list is ordered by section. */
      bolum: z.enum(PLAN_SECTIONS),
      proje_adi: z.string().nullable(),
      /** Preselected in the plan window: left over, due today or overdue, or newly assigned and never planned. */
      otomatik_secili: z.boolean(),
    }),
  ),
  /** Bugünkü toplantılar (yalnızca saat ve süre). */
  toplantilar: z.array(Range.extend({ bitis: Timestamp.nullable() })),
  /** Önceki raporun "Yarın için not" alanı. */
  dunku_not: z.string().nullable(),
  /** Yerel saatle 11:00'e kadar plan girilmedi. */
  plan_yok: z.boolean(),
  /** Kapatılmamış önceki rapor (sabah planından önce gösterilir); yoksa null. */
  kapanmamis_rapor: z.iso.date().nullable(),
  /** Gün akşam raporuyla kapatıldı; plan artık değiştirilemez. */
  gun_kapali: z.boolean(),
});
export type PlanResponse = z.infer<typeof PlanResponse>;

/**
 * Günlük işlerim: bugünün sabah planındaki işler madde madde (masaüstü ana penceresi, panelde Bugünüm).
 * GET /agent/day/{tarih}/work, GET /me/day/{tarih}/work.
 */
export const WorkItem = z.object({
  task_id: z.uuid(),
  baslik: z.string(),
  /** Yöneticinin atadığı iş. */
  atandi: z.boolean(),
  /**
   * Çalışanın kendi açtığı iş (atandi'nin tersi): yeniden adlandırılabilir ve iptal edilebilir
   * (PATCH /agent/tasks/{id}, PATCH /me/tasks/{id}).
   */
  kendi: z.boolean(),
  atayan: z.object({ employee_id: z.uuid(), ad_soyad: z.string().nullable() }).nullable(),
  tamamlandi: z.boolean(),
  tamamlanma_zamani: Timestamp.nullable(),
  /**
   * Açık Görev Pazarı'ndan üstlenilen kart: yapıldı işareti işi teslim eder, kart ilanı yayımlayan onaylayınca
   * tamamlanır; işareti kaldırmak onay bekleyen teslimi geri çeker.
   */
  acik_gorev: z.boolean(),
  /** Açık Görev kartının son teslimi: onay bekliyor, onaylandı ya da reddedildi; teslim edilmediyse null. */
  teslim: z.enum(["BEKLIYOR", "ONAYLANDI", "REDDEDILDI"]).nullable(),
});
export const WorkResponse = z.object({
  tarih: z.iso.date(),
  /** Sabah planı girildi mi; girilmediyse liste boştur. */
  plan_girildi: z.boolean(),
  /** Gün akşam raporuyla kapatıldı; işaretler değişmez. */
  gun_kapali: z.boolean(),
  /**
   * Zamanlayıcının şu an çalıştığı görev (PUT /agent/timer ile başlatılan, bugün durdurulmamış); yalnızca
   * bugün için, yoksa null. Zamanlayıcı iş günü sınırını (05:00) geçmez; iş yapıldı işaretlenince ya da
   * gün kapatılınca durur.
   */
  calisan_gorev_id: z.uuid().nullable(),
  isler: z.array(WorkItem),
});
export type WorkResponse = z.infer<typeof WorkResponse>;

/**
 * POST /agent/day/{tarih}/work, POST /me/day/{tarih}/work — hızlı ekleme: çalışan kendine görev açar ve
 * bugünün planının sonuna ekler (yalnızca bugün, gün kapanmadan). Plan henüz girilmediyse bu iş planı
 * başlatır (plan girilmiş sayılır). Yanıt GET …/work ile aynıdır.
 */
export const WorkAddRequest = z.object({ baslik: z.string().trim().min(1).max(200) });

/**
 * PUT …/work/{task_id} (işaret) ve POST …/work/{task_id} (açık görevi bugüne al: kişiye atanmış, tamamlanmamış
 * görev bugünün planına eklenir; gövdesi yoktur, yanıtı GET …/work ile aynıdır).
 */
export const WorkItemParams = DayParams.extend({ task_id: z.uuid() });

/**
 * PUT …/work/{task_id} — iş yapıldı (ya da geri alındı). Plan kalemine ve göreve yazılır: akşam raporunda
 * "Tamamlandı" hazır gelir, yöneticinin Görevler ekranında tamamlandı görünür. Yalnızca bugün, gün
 * kapanmadan.
 */
export const WorkItemUpdate = z.object({ tamamlandi: z.boolean() });

/**
 * PUT /agent/day/{tarih}/plan — en az 1 iş (üst sınır yok; 100 yalnızca yanlışlıkla gelen dev listelere
 * karşı teknik sınır) ve isteğe bağlı not.
 */
export const PlanRequest = z.object({
  gorevler: z.array(z.uuid()).min(1).max(100),
  not_metni: z.string().max(500).optional(),
});

/**
 * Akşam raporundaki "Bugün ne başardın?": her öğe somut bir örnektir (ne yapıldı, sonucu ne oldu). Alt sınır
 * "çalıştım", "işler iyi" gibi içi boş yanıtları eler; pencereler aynı sınırları kullanır.
 */
export const ACHIEVEMENT_MIN_CHARS = 15;
export const ACHIEVEMENT_MAX_CHARS = 300;
export const ACHIEVEMENT_MAX_COUNT = 10;

const TaskTime = z.object({ task_id: z.uuid(), baslik: z.string(), sure_sn: z.number().int() });

/** GET /agent/day/{tarih}/report — akşam raporu için ön doldurulmuş veri. */
export const ReportResponse = z.object({
  tarih: z.iso.date(),
  gun_kapali: z.boolean(),
  planli: z.array(TaskTime.extend({ durum: z.enum(PLAN_ITEM_STATES).nullable(), bloke_nedeni: z.string().nullable() })),
  plan_disi: z.array(TaskTime),
  toplantilar: z.array(Range.extend({ calendar_event_id: z.uuid().nullable(), sure_sn: z.number().int() })),
  toplanti_sn: z.number().int(),
  /** Görevlere dağıtılabilecek aktif süre. */
  gorevsiz: z.array(Range),
  gorevsiz_sn: z.number().int(),
  /** Bir kategoriye ya da göreve dağıtılabilecek boşta süre. */
  aciklanmamis: z.array(Range),
  aciklanmamis_sn: z.number().int(),
  /** Saha aralıkları (görevlere dağıtılabilir). */
  saha: z.array(Range),
  /** "Bugün ne başardın?" yanıtları; rapor onaylanmadıysa ya da yanıt verilmediyse boş. */
  basarilar: z.array(z.string()),
  yarin_notu: z.string().nullable(),
});
export type ReportResponse = z.infer<typeof ReportResponse>;

/**
 * POST /agent/day/{tarih}/close, POST /me/day/{tarih}/close — raporu onaylar ve günü kapatır. Yalnızca
 * bugün ve önceki 7 gün (400); kapatılmış gün yeniden kapatılmaz (409). Bugün kapatılınca çalışan
 * zamanlayıcı durur. Diziler verilmezse boş sayılır.
 */
export const CloseRequest = z.object({
  /** Her planlı görev için durum (planda görev varsa zorunlu). */
  durumlar: z
    .array(
      z.object({
        task_id: z.uuid(),
        durum: z.enum(PLAN_ITEM_STATES),
        bloke_nedeni: z.string().min(1).max(300).optional(),
      }),
    )
    .max(100)
    .default([]),
  /** GÖREVSİZ, AÇIKLANMAMIŞ ya da SAHA süresinin görevlere dağıtımı. */
  dagitimlar: z.array(Range.extend({ task_id: z.uuid() })).max(100).default([]),
  /** Açıklanmamış sürenin ya da öğle arası etiketinin kategoriye çevrilmesi. */
  siniflandirmalar: z
    .array(Range.extend({ secim: z.enum(["MOLA", "TOPLANTI", "TELEFON", "BILGISAYAR_DISI", "DIGER"]), not_metni: z.string().max(500).optional() }))
    .max(100)
    .default([]),
  /**
   * "Bugün ne başardın?": en az bir somut örnek. Masaüstü ve panel zorunlu tutar; alanı bilmeyen eski
   * sürümler günü kapatabilsin diye sunucu eksikliğini kabul eder.
   */
  basarilar: z.array(z.string().trim().min(ACHIEVEMENT_MIN_CHARS).max(ACHIEVEMENT_MAX_CHARS)).min(1).max(ACHIEVEMENT_MAX_COUNT).optional(),
  yarin_notu: z.string().max(500).optional(),
});
export type CloseRequest = z.infer<typeof CloseRequest>;

export const CloseResponse = z.object({ tarih: z.iso.date(), rapor_zamani: Timestamp });

/** POST /agent/day/{tarih}/start — "Güne başla": kişisel cihazda toplama bu andan gün sonuna açılır. */
export const StartResponse = z.object({ tarih: z.iso.date(), zaman: Timestamp });

// ───────────── Saha bildirimi ─────────────

export const FIELD_DAY_STATES = ["BEKLIYOR", "ONAYLANDI", "REDDEDILDI", "IPTAL"] as const;

export const FieldDay = z.object({
  id: z.uuid(),
  planlanan: Range,
  gerceklesen: Range.nullable(),
  crm_musteri_id: z.string().nullable(),
  not_metni: z.string().nullable(),
  durum: z.enum(FIELD_DAY_STATES),
  /** Başlangıcından sonra açılan (bildirimsiz) saha günü; gerekçe zorunludur. */
  sonradan: z.boolean(),
});

export type FieldDay = z.infer<typeof FieldDay>;

/**
 * POST /agent/field-days — saha bildirimi açar ya da gerçekleşen saatleri girer.
 * Tam gün / yarım gün / saat aralığı istemcide aralığa çevrilir.
 */
export const FieldDayRequest = z.discriminatedUnion("islem", [
  z.object({
    islem: z.literal("BILDIR"),
    /** İstemcinin ürettiği kimlik (tekrar gönderimde çift kayıt olmaz). */
    id: z.uuid(),
    baslangic: Timestamp,
    bitis: Timestamp,
    crm_musteri_id: z.string().max(100).optional(),
    /** Kısa not; başlangıçtan sonra açılan bildirimde gerekçe olarak zorunlu. */
    not_metni: z.string().max(500).optional(),
  }),
  z.object({
    islem: z.literal("GERCEKLESEN"),
    id: z.uuid(),
    baslangic: Timestamp,
    bitis: Timestamp,
  }),
]);

export const FieldDaysResponse = z.object({ saha_gunleri: z.array(FieldDay) });
