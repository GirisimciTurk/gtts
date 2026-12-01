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
