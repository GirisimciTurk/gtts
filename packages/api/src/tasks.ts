import { z } from "zod";
import { TASK_KINDS } from "./agent.js";
import { Person } from "./approvals.js";

/**
 * Görev listesi ve proje listesi (CRM). Şartname v2 → Görev ve zaman katmanı; Kim neyi görür, kural 3
 * ("Görevler departman içinde kalır").
 *
 * Herkes kendine görev açar. Yönetici zinciri (vekalet dahil) yönettiği birim ve alt birimlerdeki
 * kişilere görev atar; ekip arkadaşları birbirine atayamaz. Görevleri atanan kişi, açan kişi, atananın
 * ekip arkadaşları ve yönetici zinciri görür. Proje, atanan kişinin ekibinin proje listesinden seçilir;
 * listeyi ekibin yönetici zinciri (ekip lideri ve üstü) yönetir.
 */

const Timestamp = z.iso.datetime({ offset: true });
export const TASK_STATES = ["ACIK", "TAMAMLANDI"] as const;

/**
 * Story point (SynergyHub): işin göreli büyüklüğü, Fibonacci ölçeği. Kartın puanını atanan kişi belirlemez;
 * görevi düzenleyebilen başka biri (açan, yönetici zinciri, GOREV_ATA) belirler. Açık Görev Pazarından gelen
 * kartın puanı ilandan gelir, teslimi onaylanan kartın puanı kilitlenir.
 */
export const STORY_POINTS = [1, 2, 3, 5, 8, 13] as const;
export const StoryPoint = z.literal(STORY_POINTS);

export const PARA_BIRIMLERI = ["USD", "EUR", "TRY"] as const;
export const ParaBirimi = z.enum(PARA_BIRIMLERI);

/**
 * İş başına sabit ücret (9 Aralık 2026): serbest uzmanın kartı için anlaşılan tutar. Pod Lideri (kartı
 * düzenleyebilen, atanan kişi değil) koyar; teslim onaylanınca hakedişe girer. Kartta onay bekleyen ya da
 * onaylanan beyan varken değişmez. Sabit ücretli kartta saat ve story point primi ayrıca ödenmez.
 */
export const SabitUcret = z.object({
  tutar: z.number().positive().max(100_000).multipleOf(0.01),
  para_birimi: ParaBirimi,
});
export type SabitUcret = z.infer<typeof SabitUcret>;

export const TaskProject = z.object({ id: z.uuid(), ad: z.string() });

export const Task = z.object({
  id: z.uuid(),
  baslik: z.string(),
  atanan: Person,
  olusturan: Person,
  /** Görevi atanandan başkası açtı ("X tarafından atandı"). */
  atandi: z.boolean(),
  proje: TaskProject.nullable(),
  crm_musteri_id: z.string().nullable(),
  is_turu: z.enum(TASK_KINDS).nullable(),
  durum: z.enum(TASK_STATES),
  olusturma_zamani: Timestamp,
  tamamlanma_zamani: Timestamp.nullable(),
  story_point: StoryPoint.nullable(),
  /** Kart Açık Görev Pazarından üstlenildi (puanı ilandan gelir, değişmez). */
  acik_gorev_id: z.uuid().nullable(),
  /** Teslim beyanı onaylandı: puan kilitli. */
  teslim_onaylandi: z.boolean(),
  /** Serbest uzmanın kartında anlaşılan sabit ücret; yoksa null. */
  sabit_ucret: SabitUcret.nullable(),
  /**
   * İsteyen bu görevi düzenleyip tamamlayabilir mi: atanan, açan, atananın yönetici zinciri ya da atananın
   * birimini kapsayan GOREV_ATA yetkisi olan.
   */
  duzenlenebilir: z.boolean(),
});
export type Task = z.infer<typeof Task>;

/** GET /tasks — görebildiği görevler; açıklar önce, yeniden eskiye. */
export const TasksQuery = z.object({
  /** Varsayılan ACIK; "HEPSI" tamamlananları da getirir (çalışanın iptal ettiği görevler listelenmez). */
  durum: z.enum([...TASK_STATES, "HEPSI"]).default("ACIK"),
  /** Yalnızca bu kişiye atananlar. */
  atanan_id: z.uuid().optional(),
  /** CRM birim kimliği: bu birimde ya da alt birimlerinde bugün üye olanlara atanan görevler. */
  birim: z.string().min(1).max(100).optional(),
  proje_id: z.uuid().optional(),
  crm_musteri_id: z.string().min(1).max(100).optional(),
  /** Başlıkta geçen metin (büyük/küçük harf duyarsız). */
  ara: z.string().trim().min(1).max(100).optional(),
  limit: z.coerce.number().int().min(1).max(500).default(200),
  /** Sayfalama: önceki yanıtın `sonraki` değeri. */
  sonraki: z.string().max(200).optional(),
});

export const TasksResponse = z.object({
  gorevler: z.array(Task),
  /** Devamı varsa bir sonraki sayfa için `sonraki` parametresi; yoksa null. */
  sonraki: z.string().nullable(),
});

/** POST /tasks — yalnızca başlık yeterli; atanan verilmezse isteyen. */
export const TaskCreate = z.object({
  /** İstemcinin ürettiği kimlik (tekrar gönderimde çift görev açılmaz). */
  id: z.uuid(),
  baslik: z.string().trim().min(1).max(200),
  atanan_id: z.uuid().optional(),
  /** Atanan kişinin ekibinin proje listesinden. */
  proje_id: z.uuid().optional(),
  crm_musteri_id: z.string().trim().min(1).max(100).optional(),
  is_turu: z.enum(TASK_KINDS).optional(),
  /** Yalnızca başkasına açılan görevde: kendi kartının puanını kimse belirlemez. */
  story_point: StoryPoint.optional(),
  /** Yalnızca serbest uzmana açılan görevde. */
  sabit_ucret: SabitUcret.optional(),
  /**
   * Kartı dış pazarlamacının onaylı satışına bağlar (iç ekibe bağlama): açan PAZARLAMA yetkisi ya da satışın bağlandığı
   * birimde GOREV_ATA ister; satışa tek kart bağlanır, pazarlamacı işin durumunu görür.
   */
  satis_id: z.uuid().optional(),
});

/** PATCH /tasks/{id} — verilen alanlar değişir; null proje, müşteri ve iş türünü kaldırır. */
export const TaskUpdate = z
  .object({
    baslik: z.string().trim().min(1).max(200),
    /** Yeniden atama: yalnızca yönetici zinciri. */
    atanan_id: z.uuid(),
    proje_id: z.uuid().nullable(),
    crm_musteri_id: z.string().trim().min(1).max(100).nullable(),
    is_turu: z.enum(TASK_KINDS).nullable(),
    durum: z.enum(TASK_STATES),
    /** Atanan kişi değiştiremez; null kaldırır. */
    story_point: StoryPoint.nullable(),
    /** Atanan kişi değiştiremez; yalnızca serbest uzmanın kartı, onay bekleyen ya da onaylanan beyanı yokken. null kaldırır. */
    sabit_ucret: SabitUcret.nullable(),
  })
  .partial()
  .refine((b) => Object.keys(b).length > 0, { message: "En az bir alan gerekli" });

export const TaskParams = z.object({ id: z.uuid() });

// ───────────── Proje listesi ─────────────

export const Project = z.object({
  id: z.uuid(),
  ad: z.string(),
  aktif: z.boolean(),
  /** Projenin ait olduğu ekip. */
  birim: z.object({ crm_birim_id: z.string().nullable(), ad: z.string() }),
  /** İsteyen bu listeyi yönetebilir mi (ekibin yönetici zinciri). */
  yonetebilir: z.boolean(),
});

/** GET /projects — bir ekibin proje listesi (üyeleri ve yönetici zinciri görür). */
export const ProjectsQuery = z.object({
  /** Ekibin CRM birim kimliği; verilmezse isteyenin bugünkü ekibi. */
  birim: z.string().min(1).max(100).optional(),
  /** Pasif projeleri de getir. */
  pasifler: z.enum(["true", "false"]).default("false").transform((v) => v === "true"),
});

export type Project = z.infer<typeof Project>;

export const ProjectsResponse = z.object({ projeler: z.array(Project) });

/** POST /projects — ekibin yönetici zinciri ekler. */
export const ProjectCreate = z.object({
  id: z.uuid(),
  /** Ekibin CRM birim kimliği. */
  birim: z.string().min(1).max(100),
  ad: z.string().trim().min(1).max(200),
});

/** PATCH /projects/{id} — ad ya da aktiflik; pasif proje yeni görevlerde seçilemez, eski görevlerde kalır. */
export const ProjectUpdate = z
  .object({ ad: z.string().trim().min(1).max(200), aktif: z.boolean() })
  .partial()
  .refine((b) => Object.keys(b).length > 0, { message: "En az bir alan gerekli" });

export const ProjectParams = z.object({ id: z.uuid() });
