import { z } from "zod";
import { LeaveType } from "./leave.js";

/**
 * Tatil takvimi ve izin türü yönetimi (CRM, İK). Şartname v2 → Resmi tatil takvimi; İzin türleri.
 *
 * Takvim ülke ve yıl başınadır. Türkiye takvimi ilk açıldığında sabit tarihli resmi tatiller hazır
 * gelir; Ramazan ve Kurban bayramları arifeleriyle (arife 13:00'ten sonra, yarım gün) Diyanet takvimi
 * bilinen yıllarda onaylanmamış takvime kendiliğinden eklenir, diğer yıllarda İK girer. İK takvimi onaylar.
 * Aralıkta gelecek yılın takvimi onaylanmamışsa İK'ya hatırlatma döner.
 */

const Ulke = z
  .string()
  .regex(/^[A-Za-z]{2}$/, "İki harfli ülke kodu")
  .transform((s) => s.toUpperCase());

export const HolidaysQuery = z.object({
  yil: z.coerce.number().int().min(2000).max(2100).optional(),
  /** Varsayılan: izleyenin ülkesi. */
  ulke: Ulke.optional(),
});

export const Holiday = z.object({
  id: z.uuid(),
  tarih: z.iso.date(),
  ad: z.string(),
  /** TAM: bütün gün; OGLEDEN_SONRA: `baslangic_saati`nden (varsayılan 13:00) gün sonuna. */
  kapsam: z.enum(["TAM", "OGLEDEN_SONRA"]),
  baslangic_saati: z.string().nullable(),
  tur: z.enum(["RESMI", "SIRKET"]),
  /** null: bütün şirket (o ülkedeki çalışanlar). */
  ofis_kodu: z.string().nullable(),
  /** Sistemin hazır getirdiği sabit tarihli tatil (İK girmedi). */
  sabit: z.boolean(),
});

export const HolidayCalendarStatus = z.object({
  yil: z.number().int(),
  ulke: z.string(),
  onaylandi: z.boolean(),
  onaylayan: z.uuid().nullable(),
  onay_zamani: z.iso.datetime({ offset: true }).nullable(),
});

/** Hazır tatil önerisi: Diyanet takvimindeki dini bayram günü ya da arifesi. */
export const HolidaySuggestion = z.object({
  tarih: z.iso.date(),
  ad: z.string(),
  kapsam: z.enum(["TAM", "OGLEDEN_SONRA"]),
  baslangic_saati: z.string().nullable(),
});

export const HolidaysResponse = z.object({
  takvim: HolidayCalendarStatus,
  tatiller: z.array(Holiday),
  /**
   * Takvimde olmayan dini bayram günleri (Diyanet takvimi bilinen yıllarda). Onaylanmamış takvime
   * kendiliğinden eklendiği için yalnızca onaylanmış takvimde dolu olur; İK isterse listeye ekler.
   * O tarihte kaldırılmış ya da başka adla girilmiş bir tatil varsa önerilmez.
   */
  oneriler: z.array(HolidaySuggestion),
  /** Yalnızca İK'ya: onaylanmamış takvimler (aralıkta gelecek yıl, yıl içinde bu yıl). */
  hatirlatmalar: z.array(z.object({ yil: z.number().int(), ulke: z.string(), mesaj: z.string() })),
});

const Saat = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "SS:DD biçiminde saat");

export const HolidayInput = z.object({
  tarih: z.iso.date(),
  ad: z.string().trim().min(1).max(100),
  kapsam: z.enum(["TAM", "OGLEDEN_SONRA"]).default("TAM"),
  /** Yalnızca OGLEDEN_SONRA; verilmezse 13:00. */
  baslangic_saati: Saat.nullish(),
  tur: z.enum(["RESMI", "SIRKET"]),
  /** Yalnızca o ofise uygulanan şirket tatili; boşsa bütün şirket. */
  ofis_kodu: z.string().trim().min(1).max(20).nullish(),
});

export const HolidaysPut = z.object({
  /** Yılın bütün listesi: listede olmayan tatiller kaldırılır. */
  tatiller: z.array(HolidayInput).max(100),
  /** Takvimi onayla (yıl sonu hatırlatması kalkar). Onay geri alınmaz; sonraki değişiklikler denetim kaydına yazılır. */
  onayla: z.boolean().default(false),
});

export const HolidaysPutResponse = HolidaysResponse.extend({
  /** Takvim değişikliği yüzünden düşülen günü değişen izin talepleri. */
  duzeltilen_izinler: z.array(z.object({ id: z.uuid(), employee_id: z.uuid(), onceki_gun: z.number(), yeni_gun: z.number() })),
});

export const LeaveTypesQuery = z.object({
  /** İK: pasif türler de listelenir. */
  hepsi: z
    .enum(["true", "false"])
    .transform((v) => v === "true")
    .optional(),
});

export const LeaveTypeAdmin = LeaveType.extend({ aktif: z.boolean() });
export const LeaveTypesAdminResponse = z.object({ turler: z.array(LeaveTypeAdmin) });

export const LeaveTypeCreate = z.object({
  ad: z.string().trim().min(1).max(100),
  birim: z.enum(["GUN", "YARIM_GUN", "SAAT"]),
  bakiyeden_duser: z.boolean(),
  /** Sağlık raporu gibi: türü yalnızca çalışan ve İK görür, kararı İK verir. */
  ozel_nitelikli: z.boolean().default(false),
});

/** Birim ve özel nitelik değişmez; bakiyeden düşme değişikliği yalnızca yeni talepleri etkiler. */
export const LeaveTypeUpdate = z
  .object({
    ad: z.string().trim().min(1).max(100).optional(),
    bakiyeden_duser: z.boolean().optional(),
    aktif: z.boolean().optional(),
  })
  .refine((b) => Object.keys(b).length > 0, { message: "En az bir alan" });

export const LeaveTypeParams = z.object({ id: z.coerce.number().int().positive() });
