import { z } from "zod";

/**
 * Haftalık Global Demo Day (SynergyHub). Her cuma 17:00 (İstanbul) 15 dakikalık canlı oturum; kaydı sonra izlenir.
 * Hafta içinde herkes bir işi (kendisinin ya da başkasının) aday gösterir; İK en fazla üçünü sahneye alır (3'er
 * dakikalık sunum). Oturum başlayınca sahne kilitlenir ve alkış oylaması açılır; hafta sonunda (pazar bitince,
 * İstanbul) kapanır. Herkes bir oy verir, değiştirebilir; kendi işine oy veremez. Geçen haftanın en iyisi (Haftanın
 * En İyisi) bu Demo Day'de teşekkür notu yazar.
 */
export const DEMO_SAAT_DILIMI = "Europe/Istanbul";
export const DEMO_BASLANGIC = "17:00";
export const DEMO_SURE_DK = 15;
export const DEMO_SAHNE = 3;
/** Kişi başına haftalık aday gösterme sınırı. */
export const DEMO_ONERI_SINIRI = 3;
export const DEMO_DURUMLARI = ["ONERI", "OYLAMA", "KAPANDI"] as const;

const Kisi = z.object({ employee_id: z.uuid(), ad_soyad: z.string().nullable(), sehir: z.string().nullable() });
const Hafta = z.iso.date().refine((d) => new Date(`${d}T00:00:00Z`).getUTCDay() === 1, { message: "Hafta bir pazartesi olmalı" });
const Baglanti = z
  .string()
  .trim()
  .max(500)
  .regex(/^https:\/\/\S+$/, "https:// ile başlayan bir bağlantı");

export const DemoEntry = z.object({
  id: z.uuid(),
  sahip: Kisi,
  /** Aday gösteren; kişi imha edildiyse null. */
  oneren: Kisi.nullable(),
  baslik: z.string(),
  aciklama: z.string(),
  baglanti: z.string().nullable(),
  /** Sahne sırası (1–3); null ise aday. */
  sira: z.number().int().nullable(),
  /** Oylama açılınca görünür. */
  oy: z.number().int().nullable(),
  zaman: z.iso.datetime({ offset: true }),
});
export type DemoEntry = z.infer<typeof DemoEntry>;

export const DemoDayResponse = z.object({
  hafta: Hafta,
  baslangic: z.iso.datetime({ offset: true }),
  bitis: z.iso.datetime({ offset: true }),
  /** Oylamanın kapandığı an (hafta sonu, İstanbul). */
  kapanis: z.iso.datetime({ offset: true }),
  durum: z.enum(DEMO_DURUMLARI),
  canli_baglanti: z.string().nullable(),
  kayit_baglanti: z.string().nullable(),
  adaylar: z.array(DemoEntry),
  /** Bu kişinin oy verdiği iş. */
  oyum: z.uuid().nullable(),
  /** Oylama kapanınca en çok oyu alan(lar); eşitlikte hepsi. */
  kazananlar: z.array(z.uuid()),
  /** Geçen haftanın en iyisi ve teşekkür notu. */
  tesekkur: z.array(z.object({ calisan: Kisi, metin: z.string().nullable() })),
  /** Bu kişi teşekkür notu yazabilir mi (geçen haftanın en iyisi, oylama kapanmadan). */
  tesekkur_yazabilir: z.boolean(),
  /** Bu kişi sahneyi ve oturum bağlantılarını yönetebilir mi (İK). */
  yonetebilir: z.boolean(),
  onceki_hafta: Hafta,
  sonraki_hafta: Hafta.nullable(),
});
export type DemoDayResponse = z.infer<typeof DemoDayResponse>;

/** GET /demo-day */
export const DemoDayQuery = z.object({ hafta: Hafta.optional() });

/** POST /demo-day/entries — bu haftanın Demo Day'ine aday iş (oturum başlamadan). */
export const DemoEntryCreate = z.object({
  sahip_id: z.uuid(),
  baslik: z.string().trim().min(3).max(120),
  aciklama: z.string().trim().max(1000).default(""),
  baglanti: Baglanti.nullable().default(null),
});
export const DemoEntryParams = z.object({ id: z.uuid() });
/** PUT /demo-day/entries/{id}/stage — İK; oturum başlamadan. */
export const DemoStageUpdate = z.object({ sira: z.number().int().min(1).max(DEMO_SAHNE).nullable() });
/** PUT /demo-day/vote — oylama açıkken. */
export const DemoVote = z.object({ entry_id: z.uuid() });
/** PUT /demo-day/session — İK; bu ya da sonraki haftaların oturum ve kayıt bağlantısı. */
export const DemoSessionUpdate = z.object({
  hafta: Hafta,
  canli_baglanti: Baglanti.nullable(),
  kayit_baglanti: Baglanti.nullable(),
});
/** PUT /demo-day/thanks — geçen haftanın en iyisi; bu haftanın Demo Day'i için. */
export const DemoThanks = z.object({ metin: z.string().trim().min(3).max(500) });
