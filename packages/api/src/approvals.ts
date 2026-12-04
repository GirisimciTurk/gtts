import { z } from "zod";
import { FIELD_DAY_STATES } from "./day.js";

/**
 * Onay kuyruğu ve saha bildirimleri (CRM). Şartname v2 → CRM ekranları → Onay kuyruğu, Saha bildirimleri.
 * Talep çalışanın doğrudan yöneticisine gider; yönetici izindeyse vekiline, vekili yoksa bir üst kademeye.
 */

const Timestamp = z.iso.datetime({ offset: true });
const Interval = z.object({ baslangic: Timestamp, bitis: Timestamp });

export const Person = z.object({ employee_id: z.uuid(), crm_personel_id: z.string(), ad_soyad: z.string().nullable() });

export const FieldDaysQuery = z.object({
  /** true: yalnızca kullanıcının karar vermesi beklenen bildirimler (onay kuyruğu). */
  bekleyen: z
    .enum(["true", "false"])
    .default("false")
    .transform((v) => v === "true"),
  from: z.iso.date().optional(),
  to: z.iso.date().optional(),
});

/** Ekip arkadaşı ve ofis müdürü yalnızca "sahada" bilgisini görür: durum, müşteri ve not null döner. */
export const FieldDayItem = z.object({
  id: z.uuid(),
  calisan: Person,
  aralik: Interval,
  durum: z.enum(FIELD_DAY_STATES).nullable(),
  crm_musteri_id: z.string().nullable(),
  not_metni: z.string().nullable(),
  /** Kullanıcı bu bildirime karar verebilir mi (bekliyorsa). */
  karar_verebilir: z.boolean(),
});

export const FieldDaysListResponse = z.object({ saha_gunleri: z.array(FieldDayItem) });

export const DecisionParams = z.object({ id: z.uuid() });

export const DecisionRequest = z
  .object({
    karar: z.enum(["ONAYLA", "REDDET"]),
    /** Ret gerekçesi zorunludur. */
    gerekce: z.string().trim().max(500).optional(),
  })
  .refine((d) => d.karar === "ONAYLA" || !!d.gerekce, { message: "Ret için gerekçe yazılmalı", path: ["gerekce"] });

export const DecisionResponse = z.object({
  id: z.uuid(),
  durum: z.enum(["ONAYLANDI", "REDDEDILDI"]),
  onaylayan: z.uuid(),
  karar_zamani: Timestamp,
});

// ───────────── Düzeltme talepleri ─────────────

/** Değişiklik türleri; onaylanınca ayrı kayıt olarak eklenir (ham veri değişmez). */
export const CorrectionChange = z.discriminatedUnion("tur", [
  /** Aralığı toplantı, mola ya da diğer olarak sınıflandırır. */
  z.object({ tur: z.literal("SINIFLANDIRMA"), aralik: Interval, kategori: z.enum(["TOPLANTI", "MOLA", "DIGER"]) }),
  /** Aralığı (bana atanmış) bir göreve yazar. */
  z.object({ tur: z.literal("GOREV"), aralik: Interval, task_id: z.uuid() }),
  /** "Müşterideydim": onaylanınca bildirimsiz saha günü olarak işlenir. */
  z.object({
    tur: z.literal("SAHA"),
    aralik: Interval,
    crm_musteri_id: z.string().max(100).nullable().default(null),
    not_metni: z.string().max(500).nullable().default(null),
  }),
  /** Geliş ve/veya çıkış saati (en az biri). */
  z
    .object({ tur: z.literal("MESAI"), gelis: Timestamp.nullable().default(null), cikis: Timestamp.nullable().default(null) })
    .refine((m) => m.gelis !== null || m.cikis !== null, { message: "Geliş ya da çıkış verilmeli" }),
]);
export type CorrectionChange = z.infer<typeof CorrectionChange>;

export const CorrectionCreate = z.object({
  /** Düzeltilen iş günü (05:00–05:00, çalışanın saat dilimi). */
  tarih: z.iso.date(),
  degisiklik: CorrectionChange,
  gerekce: z.string().trim().min(1).max(1000),
});

export const CorrectionsQuery = FieldDaysQuery;

export const Correction = z.object({
  id: z.uuid(),
  calisan: Person,
  tarih: z.iso.date(),
  tur: z.enum(["SINIFLANDIRMA", "GOREV", "SAHA", "MESAI"]),
  /** Talep anındaki kayıt (sunucu doldurur): aralıktaki zaman çizelgesi ya da geliş/çıkış. */
  eski_deger: z.unknown(),
  yeni_deger: CorrectionChange,
  gerekce: z.string(),
  durum: z.enum(["BEKLIYOR", "ONAYLANDI", "REDDEDILDI"]),
  talep_zamani: Timestamp,
  karar_zamani: Timestamp.nullable(),
  karar_gerekcesi: z.string().nullable(),
  karar_verebilir: z.boolean(),
});

export const CorrectionsResponse = z.object({ duzeltmeler: z.array(Correction) });

// ───────────── Fazla çalışma ─────────────

/**
 * Haftalık 45 saati aşan çalışma (yalnızca Türkiye'deki çalışanlar). Hafta bitince onaylayanın
 * kuyruğuna düşer; karar verilmemiş ya da karardan sonra hesabı değişmiş haftalar bekler.
 */
export const OvertimeQuery = z.object({
  /** true: kararı kullanıcıya düşen bekleyen haftalar; false: kullanıcının kendi haftaları. */
  bekleyen: z
    .enum(["true", "false"])
    .default("false")
    .transform((v) => v === "true"),
  /** Varsayılan: son 8 hafta. */
  from: z.iso.date().optional(),
  to: z.iso.date().optional(),
});

export const OvertimeDecision = z.object({
  durum: z.enum(["ONAYLANDI", "REDDEDILDI"]),
  /** Karar anındaki hesaplanan fazla çalışma. */
  hesaplanan_sn: z.number().int(),
  onaylanan_sn: z.number().int(),
  karar_veren: z.string().nullable(),
  gerekce: z.string().nullable(),
  karar_zamani: Timestamp,
});

export const OvertimeWeek = z.object({
  calisan: Person,
  /** Pazartesi. */
  hafta: z.iso.date(),
  net_calisma_sn: z.number().int(),
  /** Şu anki hesapla 45 saati aşan süre. */
  fazla_sn: z.number().int(),
  karar: OvertimeDecision.nullable(),
  /** Karar yok ya da karardan sonra hesap değişti. */
  bekliyor: z.boolean(),
  karar_verebilir: z.boolean(),
});
export type OvertimeWeek = z.infer<typeof OvertimeWeek>;

export const OvertimeListResponse = z.object({ haftalar: z.array(OvertimeWeek) });

export const OvertimeDecisionRequest = z
  .object({
    employee_id: z.uuid(),
    hafta: z.iso.date(),
    karar: z.enum(["ONAYLA", "REDDET"]),
    /** Yalnızca ONAYLA: onaylanan süre (sn); verilmezse hesaplananın tamamı. */
    onaylanan_sn: z.number().int().min(0).optional(),
    /** Ret ve kısmi onayda zorunlu. */
    gerekce: z.string().trim().max(500).optional(),
  })
  .refine((d) => d.karar === "ONAYLA" || !!d.gerekce, { message: "Ret için gerekçe yazılmalı", path: ["gerekce"] });
