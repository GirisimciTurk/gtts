import { z } from "zod";

/**
 * Dış pazarlamacı (kullanıcı kararı, 9 Aralık 2026). Şirket dışından çalışan pazarlamacı, şirkete getirdiği satışın
 * tahsilatından komisyon alır. Pazarlamacı satabileceği işlere (katalog) eşlenir; komisyon oranı işe göre değişir.
 * Katalogu, eşleştirmeyi ve satış onayını PAZARLAMA yetkisi olan yönetir (şirket geneli).
 *
 * Pazarlamacı (çalışma türü PAZARLAMACI) izlenmez ve şirket içi ekranlara giremez: oturumu yalnızca kendi alanına
 * (/marketing/me/...), Hakedişim'e, Hesabım'a ve bildirimlere açılır.
 */

const Timestamp = z.iso.datetime({ offset: true });
const Kisi = z.object({ employee_id: z.uuid(), ad_soyad: z.string().nullable(), sehir: z.string().nullable() });
const Birim = z.object({ id: z.uuid(), ad: z.string().nullable() });

/** Komisyon oranı: tahsilatın yüzdesi (ör. 10 = %10). */
export const KomisyonOrani = z.number().positive().max(100).multipleOf(0.01);

export const SalesOffering = z.object({
  id: z.uuid(),
  ad: z.string(),
  /** Tanıtım bilgisi: pazarlamacı müşteriye anlatırken kullanır. */
  aciklama: z.string(),
  komisyon_orani: z.number(),
  /** İşi yapan birim; satış onaylanınca varsayılan olarak bu birime bağlanır. */
  birim: Birim.nullable(),
  /** Pasif iş katalogda kalır ama yeni satış bildirilemez. */
  aktif: z.boolean(),
  pazarlamacilar: z.array(Kisi),
  guncelleme: Timestamp,
});
export type SalesOffering = z.infer<typeof SalesOffering>;
export const SalesOfferingsResponse = z.object({
  isler: z.array(SalesOffering),
  /** İşi yapacak birim seçenekleri (PAZARLAMA yetkisi organizasyonu görmeyi kapsamaz; ad sırasıyla). */
  birimler: z.array(z.object({ id: z.uuid(), ad: z.string() })),
});
export const SalesOfferingParams = z.object({ id: z.uuid() });

const IsAdi = z.string().trim().min(3).max(120);
const Tanitim = z.string().trim().max(4000);

export const SalesOfferingCreate = z.object({
  ad: IsAdi,
  aciklama: Tanitim.default(""),
  komisyon_orani: KomisyonOrani,
  birim_id: z.uuid().nullable().default(null),
});
export type SalesOfferingCreate = z.infer<typeof SalesOfferingCreate>;

/** Kısmi güncelleme. Oran değişikliği yalnızca sonraki satışları etkiler: onaylanan satış oranı kendine kilitler. */
export const SalesOfferingUpdate = z
  .object({ ad: IsAdi, aciklama: Tanitim, komisyon_orani: KomisyonOrani, birim_id: z.uuid().nullable(), aktif: z.boolean() })
  .partial()
  .refine((o) => Object.keys(o).length > 0, "En az bir alan verilmeli");
export type SalesOfferingUpdate = z.infer<typeof SalesOfferingUpdate>;

export const Marketer = z.object({
  calisan: Kisi,
  crm_personel_id: z.string(),
  eposta: z.string().nullable(),
  /** Eşlendiği işler. */
  isler: z.array(z.object({ id: z.uuid(), ad: z.string(), aktif: z.boolean() })),
});
export type Marketer = z.infer<typeof Marketer>;
export const MarketersResponse = z.object({ pazarlamacilar: z.array(Marketer) });
export const MarketerParams = z.object({ employee_id: z.uuid() });

/** Pazarlamacının satabileceği işlerin tamamı (listede olmayan eşleşme kaldırılır). */
export const MarketerOfferingsUpdate = z.object({ is_idleri: z.array(z.uuid()).max(200) });
export type MarketerOfferingsUpdate = z.infer<typeof MarketerOfferingsUpdate>;

/** Pazarlamacının kendi alanında gördüğü iş. */
export const MyOffering = z.object({
  id: z.uuid(),
  ad: z.string(),
  aciklama: z.string(),
  komisyon_orani: z.number(),
  /** İşi yapan birimin adı. */
  birim: z.string().nullable(),
  eslesme: Timestamp,
});
export type MyOffering = z.infer<typeof MyOffering>;
export const MyOfferingsResponse = z.object({ isler: z.array(MyOffering) });
