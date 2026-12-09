import { z } from "zod";
import { ParaBirimi } from "./tasks.js";
import { CalismaTuru } from "./manage.js";

/**
 * Hakediş ve muhasebe aktarımı (SynergyHub). Muhasebe kişinin ödeme profilini tutar (ülke, ödeme para birimi;
 * serbest uzmanda saatlik ücret, belge türü, vergi kaydının doğrulandığı gün). Ay bitince ayın kurlarını girip
 * hakedişi kesinleştirir: onaylanan beyan saatleri (saatlik ücretle), tamamlanan kartlar (SP_PRIMI_USD/SP),
 * alınan kupalar (KUPA_PUANI_USD/kupa puanı), teslimi onaylanan Açık Görev ödülleri, Başarı Puanı ödülleri ve
 * teslimi onaylanan sabit ücretli kartlar (iş başına ücret; o kartın saati ve story point primi ayrıca ödenmez).
 * Kalem bir kez ödenir. Tam zamanlının kalemleri bordroya performans primi olarak gider. Serbest uzman vergi
 * kaydı doğrulanmadan ödenmez: hakedişi bekletilir ve kalemleri sonraki aya devreder.
 */
export const SP_PRIMI_USD = 5;
/** 100 kupa puanı = 50 USD. */
export const KUPA_PUANI_USD = 0.5;

export const ULKELER = ["TR", "DE", "US"] as const;
export const Ulke = z.enum(ULKELER);
export const BELGE_TURLERI = ["E_SMM", "E_ARSIV", "REVERSE_CHARGE", "W8BEN", "W9_1099NEC"] as const;
export const BelgeTuru = z.enum(BELGE_TURLERI);
export type BelgeTuru = z.infer<typeof BelgeTuru>;
/** Ülkeye göre serbest uzmanın belge türleri. */
export const ULKE_BELGELERI: Record<z.infer<typeof Ulke>, readonly BelgeTuru[]> = {
  TR: ["E_SMM", "E_ARSIV"],
  DE: ["REVERSE_CHARGE"],
  US: ["W8BEN", "W9_1099NEC"],
};
export const HAKEDIS_KALEMLERI = ["SAAT", "STORY_POINT", "KUPA", "ACIK_GOREV", "BASARI_ODULU", "SABIT_UCRET", "KOMISYON", "ILAN_PRIMI"] as const;
export const HakedisKalemi = z.enum(HAKEDIS_KALEMLERI);
export const HAKEDIS_DURUMLARI = ["ODENECEK", "BORDRO", "BEKLETILDI"] as const;
export const BEKLETME_NEDENLERI = ["ODEME_PROFILI_YOK", "VERGI_KAYDI_YOK", "SAATLIK_UCRET_YOK"] as const;

const Ay = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, "YYYY-AA");
const Kisi = z.object({ employee_id: z.uuid(), ad_soyad: z.string().nullable(), sehir: z.string().nullable() });
const Tutar = z.number();
// numeric(12, 6): en fazla 999999,999999.
const Kur = z.coerce.number().positive().max(999_999);

export const PaymentProfile = z.object({
  ulke: Ulke,
  para_birimi: ParaBirimi,
  saatlik_ucret: z.number().nullable(),
  belge_turu: BelgeTuru.nullable(),
  /** Muhasebenin vergi kaydını (mükellefiyet) doğruladığı gün; yoksa serbest uzmana ödeme çıkmaz. */
  vergi_kaydi: z.object({ tarih: z.iso.date(), dogrulayan: Kisi }).nullable(),
  guncelleme: z.iso.datetime({ offset: true }),
});
export type PaymentProfile = z.infer<typeof PaymentProfile>;

export const PaymentProfilesResponse = z.object({
  kisiler: z.array(
    z.object({
      calisan: Kisi,
      crm_personel_id: z.string(),
      calisma_turu: CalismaTuru,
      aktif: z.boolean(),
      profil: PaymentProfile.nullable(),
    }),
  ),
});
export type PaymentProfilesResponse = z.infer<typeof PaymentProfilesResponse>;

/** PUT /payment-profiles/{employee_id} — yalnızca muhasebe; kendi profilini düzenleyemez. */
export const PaymentProfileUpdate = z.object({
  ulke: Ulke,
  para_birimi: ParaBirimi,
  /** Yalnızca serbest uzman (sözleşme para biriminde). */
  saatlik_ucret: z.number().positive().max(10000).multipleOf(0.01).nullable().default(null),
  /** Serbest uzman ve pazarlamacı; ülkeye uygun olmalı (ULKE_BELGELERI). */
  belge_turu: BelgeTuru.nullable().default(null),
  vergi_kaydi_dogrulandi: z.boolean().default(false),
});
export const PaymentProfileParams = z.object({ employee_id: z.uuid() });

export const PayoutLine = z.object({
  kalem: HakedisKalemi,
  kaynak_id: z.uuid(),
  gun: z.iso.date(),
  aciklama: z.string(),
  /** Saat, story point, kupa puanı ya da 1. */
  miktar: z.number(),
  birim_tutar: z.number(),
  tutar: Tutar,
  para_birimi: ParaBirimi,
  /** Hakedişin para biriminde (ayın kuruyla); bekleyen kalemde null. */
  odeme_tutari: Tutar.nullable(),
});
export type PayoutLine = z.infer<typeof PayoutLine>;

export const Payout = z.object({
  /** Önizlemede null. */
  id: z.uuid().nullable(),
  ay: Ay,
  calisan: Kisi,
  crm_personel_id: z.string(),
  calisma_turu: CalismaTuru,
  odeme_turu: z.enum(["PERFORMANS_PRIMI", "HIZMET_BEDELI"]),
  ulke: Ulke.nullable(),
  belge_turu: BelgeTuru.nullable(),
  para_birimi: ParaBirimi,
  toplam: Tutar,
  durum: z.enum(HAKEDIS_DURUMLARI),
  bekletme_nedeni: z.enum(BEKLETME_NEDENLERI).nullable(),
  kalemler: z.array(PayoutLine),
});
export type Payout = z.infer<typeof Payout>;

const Toplamlar = z.array(z.object({ durum: z.enum(HAKEDIS_DURUMLARI), para_birimi: ParaBirimi, kisi: z.number().int(), tutar: Tutar }));

export const PayoutRun = z.object({
  ay: Ay,
  kur_eur: z.number(),
  kur_try: z.number(),
  kesinlestiren: Kisi,
  zaman: z.iso.datetime({ offset: true }),
  toplamlar: Toplamlar,
});
export type PayoutRun = z.infer<typeof PayoutRun>;

/** GET /payouts/preview — kesinleştirmeden hesap (muhasebe). */
export const PayoutPreviewQuery = z.object({ ay: Ay, kur_eur: Kur, kur_try: Kur });
export const PayoutPreviewResponse = z.object({
  ay: Ay,
  hakedisler: z.array(Payout),
  toplamlar: Toplamlar,
  /** Kesinleştirilemiyorsa nedeni (ay bitmedi, sıradaki ay değil, Başarı Puanı ayı kesinleşmedi). */
  engel: z.string().nullable(),
});
export type PayoutPreviewResponse = z.infer<typeof PayoutPreviewResponse>;

/** POST /payouts/runs — ayı kesinleştirir; değişmez. */
export const PayoutRunCreate = z.object({ ay: Ay, kur_eur: Kur, kur_try: Kur });
export const PayoutRunParams = z.object({ ay: Ay });
export const PayoutRunResponse = z.object({ run: PayoutRun, hakedisler: z.array(Payout) });
export type PayoutRunResponse = z.infer<typeof PayoutRunResponse>;
export const PayoutRunsResponse = z.object({
  aylar: z.array(PayoutRun),
  /** Sıradaki kesinleştirilecek ay önerisi (son kesinleşenden sonraki ay ya da geçen ay). */
  siradaki: Ay,
});
export type PayoutRunsResponse = z.infer<typeof PayoutRunsResponse>;

/** GET /payouts/runs/{ay}/export — KALEMLER: bütün kalemler; TOPLU_ODEME: ödenecek serbest uzmanlar (toplu ödeme). */
export const PayoutExportQuery = z.object({
  tur: z.enum(["KALEMLER", "TOPLU_ODEME"]).default("KALEMLER"),
  format: z.enum(["csv", "xlsx"]).default("csv"),
});

/** GET /me/payouts — kişinin profili, kesinleşen hakedişleri ve henüz hakedişe girmemiş kalemleri. */
export const MyPayoutsResponse = z.object({
  calisma_turu: CalismaTuru,
  profil: PaymentProfile.nullable(),
  bekleyen: z.object({
    kalemler: z.array(PayoutLine),
    toplamlar: z.array(z.object({ para_birimi: ParaBirimi, tutar: Tutar })),
  }),
  hakedisler: z.array(Payout.extend({ kur_eur: z.number(), kur_try: z.number() })),
});
export type MyPayoutsResponse = z.infer<typeof MyPayoutsResponse>;
