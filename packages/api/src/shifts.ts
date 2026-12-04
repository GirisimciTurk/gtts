/**
 * Vardiyalar (yönetim). Şablon: adı ve saatleri. Atama: kişinin bir gününü belirler (şablonla çalışma,
 * şablonsuz "vardiya izni"); ataması olmayan gün kişinin varsayılan mesaisine göre hesaplanır.
 * Şablonları ve atamaları MESAI_DUZENLE yetkisi olan yönetir (atamada kişinin birimi kapsamda olmalı).
 */
import { z } from "zod";

const Saat = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "SS:DD biçiminde saat");

export const ShiftTemplate = z.object({
  id: z.uuid(),
  ad: z.string(),
  baslangic: Saat,
  /** Başlangıçtan küçükse ertesi gün (gece vardiyası, en geç 05:00). */
  bitis: Saat,
  aktif: z.boolean(),
});
export type ShiftTemplate = z.infer<typeof ShiftTemplate>;
export const ShiftTemplatesResponse = z.object({ sablonlar: z.array(ShiftTemplate) });
export const ShiftTemplateParams = z.object({ id: z.uuid() });

export const ShiftTemplateCreate = z.object({
  ad: z.string().trim().min(1).max(60),
  baslangic: Saat,
  bitis: Saat,
});
export const ShiftTemplateUpdate = z
  .object({ ad: z.string().trim().min(1).max(60), baslangic: Saat, bitis: Saat, aktif: z.boolean() })
  .partial()
  .refine((o) => Object.keys(o).length > 0, "En az bir alan verilmeli");

export const ShiftScheduleQuery = z.object({
  /** İlk gün; varsayılan bu haftanın Pazartesi'si. */
  from: z.iso.date().optional(),
  /** Gün sayısı (1–31), varsayılan 7. */
  gun: z.coerce.number().int().min(1).max(31).default(7),
});

export const ShiftSchedulePerson = z.object({
  employee_id: z.uuid(),
  crm_personel_id: z.string(),
  ad_soyad: z.string().nullable(),
  birim: z.string().nullable(),
  esnek_mesai: z.boolean(),
  mesai_baslangic: Saat.nullable(),
  mesai_bitis: Saat.nullable(),
  calisma_gunleri: z.array(z.number().int()),
  /** Aralıktaki atamalar; şablon boşsa o gün vardiya izni. */
  atamalar: z.array(z.object({ tarih: z.iso.date(), shift_id: z.uuid().nullable() })),
  /** Kullanıcı bu kişinin vardiyasını değiştirebilir mi. */
  duzenleyebilir: z.boolean(),
});
export const ShiftScheduleResponse = z.object({
  gunler: z.array(z.iso.date()),
  kisiler: z.array(ShiftSchedulePerson),
});
export type ShiftScheduleResponse = z.infer<typeof ShiftScheduleResponse>;

/** Bir ya da birden çok kişinin bir ya da birden çok gününe aynı vardiyayı yazar. */
export const ShiftAssign = z
  .object({
    employee_ids: z.array(z.uuid()).min(1).max(200),
    tarihler: z.array(z.iso.date()).min(1).max(62),
    /** VARDIYA: şablonla çalışma; IZIN: o gün çalışma yok; VARSAYILAN: atamayı kaldır (kişinin mesaisi). */
    islem: z.enum(["VARDIYA", "IZIN", "VARSAYILAN"]),
    shift_id: z.uuid().optional(),
  })
  .refine((b) => (b.islem === "VARDIYA") === !!b.shift_id, { message: "Vardiya şablonu yalnızca VARDIYA işleminde verilir", path: ["shift_id"] });
export const ShiftAssignResponse = z.object({ degisen: z.number().int() });
