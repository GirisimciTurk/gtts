import { z } from "zod";
import { BusinessDate } from "./crm.js";

/**
 * GET /plans — Ekip kartları. Şartname v2 → CRM ekranları → Ekip kartları: plan, gerçekleşen,
 * bloke olanlar, notlar. Ekip üyeleri kartları süreler olmadan, yönetici zinciri sürelerle görür.
 * Süreler kapanmış günlerden gelir (gün kapanana kadar null).
 */
export const PlansQuery = z.object({
  tarih: BusinessDate,
  /** Ekibin CRM birim kimliği; verilmezse kullanıcının o tarihteki ekibi. Departman verilirse alt birimler dahil. */
  ekip: z.string().min(1).max(100).optional(),
});

/**
 * GIRILDI: plan var. BEKLENIYOR: henüz 11:00 olmadı. PLAN_YOK: çalışma beklenen günde yerel 11:00'e
 * kadar plan girilmedi. BEKLENMIYOR: hafta tatili, tatil ya da tam gün izin.
 */
export const PlanStatus = z.enum(["GIRILDI", "BEKLENIYOR", "PLAN_YOK", "BEKLENMIYOR"]);

export const PlanCardTask = z.object({
  task_id: z.uuid(),
  baslik: z.string(),
  /** IPTAL: çalışanın kendi açıp sonradan iptal ettiği görev (geçmiş planlarda kalır). */
  gorev_durumu: z.enum(["ACIK", "TAMAMLANDI", "IPTAL"]),
  /** Sabah planında seçildi mi (false: plan dışı çalışılan, akşam raporunda eklenen). */
  planli: z.boolean(),
  /** Akşam raporundaki durum; rapor girilmediyse null. */
  durum: z.enum(["TAMAMLANDI", "DEVAM", "BLOKE"]).nullable(),
  bloke_nedeni: z.string().nullable(),
  /** Göreve kaydedilen süre; yalnızca kendisi ve yönetici zinciri görür. */
  sure_sn: z.number().int().nullable(),
});

export const PlanCard = z.object({
  employee_id: z.uuid(),
  crm_personel_id: z.string(),
  ad_soyad: z.string().nullable(),
  plan_durumu: PlanStatus,
  rapor_girildi: z.boolean(),
  plan_notu: z.string().nullable(),
  /** Akşam raporundaki "yarın için not". */
  yarin_notu: z.string().nullable(),
  /** Akşam raporundaki "Bugün ne başardın?" yanıtları; verilmediyse boş. */
  basarilar: z.array(z.string()),
  gorevler: z.array(PlanCardTask),
  /** Gün toplamları; ekip arkadaşına ve kapanmamış güne null. */
  sureler: z
    .object({ net_calisma_sn: z.number().int().nullable(), gorev_orani: z.number().nullable(), aciklanmamis_sn: z.number().int().nullable() })
    .nullable(),
});

export const PlansResponse = z.object({
  tarih: BusinessDate,
  ekip: z.object({ crm_birim_id: z.string().nullable(), ad: z.string() }),
  kartlar: z.array(PlanCard),
});
export type PlansResponse = z.infer<typeof PlansResponse>;
