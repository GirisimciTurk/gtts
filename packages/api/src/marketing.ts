import { z } from "zod";
import { ParaBirimi } from "./tasks.js";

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

// ───────────── 2. aşama: müşteri kaydı, satış bildirimi ve onayı ─────────────

/** Müşteriyi ilk kaydeden pazarlamacının koruma süresi (gün); onaylanan satış korumayı onaydan itibaren uzatır. */
export const MUSTERI_KORUMA_GUN = 90;

export const MarketingCustomer = z.object({
  id: z.uuid(),
  unvan: z.string(),
  vergi_no: z.string().nullable(),
  alan_adi: z.string().nullable(),
  yetkili: z.string(),
  iletisim: z.string(),
  notlar: z.string(),
  /** Bu ana kadar başka pazarlamacı aynı müşteriyi kaydedemez. */
  koruma_bitis: Timestamp,
  korunuyor: z.boolean(),
  /** Onaylanmış satış sayısı. */
  satis_sayisi: z.number().int(),
  zaman: Timestamp,
});
export type MarketingCustomer = z.infer<typeof MarketingCustomer>;
export const MyCustomersResponse = z.object({ musteriler: z.array(MarketingCustomer) });
/** PAZARLAMA görünümü: kaydeden pazarlamacıyla. */
export const CustomersResponse = z.object({ musteriler: z.array(MarketingCustomer.extend({ pazarlamaci: Kisi })) });
export const CustomerParams = z.object({ id: z.uuid() });

const Yetkili = z.string().trim().max(120);
const Iletisim = z.string().trim().max(200);
const Notlar = z.string().trim().max(2000);

/**
 * Müşteri kaydı. Aynı müşteri ad (şirket eki ve noktalama olmadan), vergi numarası ya da alan adıyla tanınır; başka
 * pazarlamacının koruması süren müşteri kaydedilemez.
 */
export const CustomerCreate = z.object({
  unvan: z.string().trim().min(2).max(200),
  /** Harf ve rakam dışındaki karakterler atılır; 5–20 karakter. */
  vergi_no: z.string().trim().max(30).nullable().default(null),
  /** Web adresi ya da alan adı (ör. https://www.ornek.com.tr → ornek.com.tr). */
  alan_adi: z.string().trim().max(200).nullable().default(null),
  yetkili: Yetkili.default(""),
  iletisim: Iletisim.default(""),
  notlar: Notlar.default(""),
});
export type CustomerCreate = z.infer<typeof CustomerCreate>;
/** Ünvan, vergi numarası ve alan adı korumanın dayanağıdır, değişmez; iletişim bilgileri ve notlar değişir. */
export const CustomerUpdate = z
  .object({ yetkili: Yetkili, iletisim: Iletisim, notlar: Notlar })
  .partial()
  .refine((o) => Object.keys(o).length > 0, "En az bir alan verilmeli");

export const SALE_STATES = ["BEKLIYOR", "ONAYLANDI", "REDDEDILDI", "IPTAL"] as const;
export const SaleState = z.enum(SALE_STATES);

/** Muhasebenin girdiği tahsilat; komisyon = tutar × satışın kilitli oranı. Ödenen (hakedişe giren) tahsilat silinmez. */
export const Collection = z.object({
  id: z.uuid(),
  tutar: z.number(),
  para_birimi: ParaBirimi,
  tahsil_tarihi: z.iso.date(),
  aciklama: z.string(),
  komisyon: z.number(),
  /** Komisyonu kesinleşen bir hakedişte ödendi (bekletilen hakediş ödenmiş sayılmaz). */
  odendi: z.boolean(),
});
export type Collection = z.infer<typeof Collection>;
export const CollectionCreate = z.object({
  tutar: z.number().positive().max(1e11).multipleOf(0.01),
  tahsil_tarihi: z.iso.date(),
  aciklama: z.string().trim().max(500).default(""),
});
export const CollectionParams = z.object({ id: z.uuid() });

const Gorev = z.object({ id: z.uuid(), baslik: z.string(), durum: z.enum(["ACIK", "TAMAMLANDI", "IPTAL"]), atanan: Kisi });

/** Şirket içi görünüm (PAZARLAMA ya da satışın bağlandığı birimde GOREV_ATA). */
export const MarketingSale = z.object({
  id: z.uuid(),
  pazarlamaci: Kisi,
  musteri: z.object({ id: z.uuid(), unvan: z.string(), yetkili: z.string(), iletisim: z.string() }),
  is: z.object({ id: z.uuid(), ad: z.string() }),
  /** Müşteriyle anlaşılan bedel. */
  tutar: z.number(),
  para_birimi: ParaBirimi,
  aciklama: z.string(),
  durum: SaleState,
  /** Onaylı satışta kilitli oran; beklemede katalogdaki güncel oran. */
  komisyon_orani: z.number(),
  birim: Birim.nullable(),
  gorev: Gorev.nullable(),
  karar: z.object({ veren: Kisi, zaman: Timestamp, not: z.string() }).nullable(),
  /** Tahsil edilen toplam ve doğan komisyon (satışın para biriminde). */
  tahsil_edilen: z.number(),
  komisyon: z.number(),
  tahsilatlar: z.array(Collection),
  /** Satışın bağlandığı satış ilanı. */
  ilan: z.object({ id: z.uuid(), baslik: z.string() }).nullable(),
  zaman: Timestamp,
});
export type MarketingSale = z.infer<typeof MarketingSale>;
export const SalesResponse = z.object({ satislar: z.array(MarketingSale) });
export const SalesQuery = z.object({
  durum: SaleState.optional(),
  /** Yalnızca görev kartı bağlanmamış onaylı satışlar (Görevler ekranındaki seçici). */
  gorevsiz: z.enum(["true", "false"]).transform((v) => v === "true").optional(),
});
export const SaleParams = z.object({ id: z.uuid() });

/** Pazarlamacının kendi satışı: karar verenin ve kartı yapanın adı görünmez. */
export const MySale = z.object({
  id: z.uuid(),
  musteri: z.object({ id: z.uuid(), unvan: z.string() }),
  is: z.object({ id: z.uuid(), ad: z.string() }),
  tutar: z.number(),
  para_birimi: ParaBirimi,
  aciklama: z.string(),
  durum: SaleState,
  komisyon_orani: z.number(),
  /** İşi yapan birimin adı (onaydan sonra). */
  birim: z.string().nullable(),
  /** Görev kartının durumu (birim kartı bağlayınca). */
  is_durumu: z.enum(["ACIK", "TAMAMLANDI", "IPTAL"]).nullable(),
  karar_zamani: Timestamp.nullable(),
  karar_notu: z.string(),
  tahsil_edilen: z.number(),
  /** Doğan komisyon (satışın para biriminde); ay sonunda hakedişe girer. */
  komisyon: z.number(),
  tahsilatlar: z.array(Collection.omit({ aciklama: true })),
  ilan: z.object({ id: z.uuid(), baslik: z.string() }).nullable(),
  zaman: Timestamp,
});
export type MySale = z.infer<typeof MySale>;
export const MySalesResponse = z.object({ satislar: z.array(MySale) });

export const SaleCreate = z.object({
  musteri_id: z.uuid(),
  is_id: z.uuid(),
  tutar: z.number().positive().max(1e11).multipleOf(0.01),
  para_birimi: ParaBirimi,
  aciklama: z.string().trim().max(2000).default(""),
  /** Üstlenilen satış ilanı (4. aşama): iş ve müşteri ilanınkiyle aynı olmalı; onayda ilan satılır. */
  ilan_id: z.uuid().nullable().default(null),
});
export type SaleCreate = z.infer<typeof SaleCreate>;
/** Onay: birim verilmezse katalogdaki birim; oran katalogdan kilitlenir. */
export const SaleApprove = z.object({ birim_id: z.uuid().nullable().optional(), not: z.string().trim().max(1000).default("") });
export const SaleReject = z.object({ not: z.string().trim().min(3).max(1000) });

// ───────────── 4. aşama: satış ilanları ─────────────

export const LISTING_STATES = ["ACIK", "ALINDI", "SATILDI", "KAPANDI"] as const;
export const ListingState = z.enum(LISTING_STATES);
const IlanPrimi = z.object({ tutar: z.number().positive().max(1e9).multipleOf(0.01), para_birimi: ParaBirimi });

export const MarketingListing = z.object({
  id: z.uuid(),
  baslik: z.string(),
  aciklama: z.string(),
  /** İlan bir işe bağlıysa yalnızca o işe eşlenmiş pazarlamacılar görür. */
  is: z.object({ id: z.uuid(), ad: z.string(), komisyon_orani: z.number() }).nullable(),
  /** Satışın ilk tahsilatıyla hakedişe girer. */
  prim: IlanPrimi.nullable(),
  son_tarih: z.iso.date().nullable(),
  /** Son tarihi geçen açık ilan üstlenilemez. */
  suresi_gecti: z.boolean(),
  durum: ListingState,
  /** Müşteri adayı var mı; bilgileri yalnızca üstlenen ve PAZARLAMA görür. */
  aday_var: z.boolean(),
  aday: z.object({ unvan: z.string(), yetkili: z.string(), iletisim: z.string() }).nullable(),
  /** Üstlenen: pazarlamacıya yalnızca kendisiyse görünür. */
  alan: Kisi.nullable(),
  benim: z.boolean(),
  /** Üstlenince adaydan oluşan müşteri (satış bildiriminde seçilir). */
  musteri_id: z.uuid().nullable(),
  satis: z.object({ id: z.uuid(), durum: SaleState }).nullable(),
  zaman: Timestamp,
});
export type MarketingListing = z.infer<typeof MarketingListing>;
export const ListingsResponse = z.object({ ilanlar: z.array(MarketingListing) });
export const ListingParams = z.object({ id: z.uuid() });

export const ListingCreate = z.object({
  baslik: z.string().trim().min(3).max(200),
  aciklama: z.string().trim().max(4000).default(""),
  is_id: z.uuid().nullable().default(null),
  aday: z
    .object({ unvan: z.string().trim().min(2).max(200), yetkili: z.string().trim().max(120).default(""), iletisim: z.string().trim().max(200).default("") })
    .nullable()
    .default(null),
  prim: IlanPrimi.nullable().default(null),
  son_tarih: z.iso.date().nullable().default(null),
});
export type ListingCreate = z.infer<typeof ListingCreate>;
