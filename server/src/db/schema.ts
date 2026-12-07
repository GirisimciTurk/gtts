/**
 * Drizzle tablo tanımları: yalnızca uygulamanın sorgu yazdığı tablolar.
 *
 * Şemanın kaynağı `server/migrations/*.sql` dosyalarıdır. Bölümleme, EXCLUDE kısıtları,
 * roller ve RLS Drizzle ile ifade edilemediği için migration'lar elle yazılır; buradaki
 * tanımlar o SQL ile uyumlu tutulmalıdır.
 */
import { sql } from "drizzle-orm";
import { AGENT_EVENT_TYPES } from "@gtts/api";
import {
  bigserial,
  boolean,
  pgTable,
  primaryKey,
  smallint,
  smallserial,
  text,
  time,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";

const tz = (name: string) => timestamp(name, { withTimezone: true, mode: "date" });

export const offices = pgTable("offices", {
  id: smallserial("id").primaryKey(),
  ad: text("ad").notNull(),
  tur: text("tur", { enum: ["OFIS", "YURT_DISI"] }).notNull(),
  agGecidiMaclari: text("ag_gecidi_maclari").array().notNull(),
  ogleBaslangic: time("ogle_baslangic"),
  ogleBitis: time("ogle_bitis"),
  saatDilimi: text("saat_dilimi").notNull(),
});

export const devices = pgTable("devices", {
  id: uuid("id").primaryKey(),
  employeeId: uuid("employee_id").notNull(),
  platform: text("platform", { enum: ["windows", "macos", "linux"] }).notNull(),
  sahiplik: text("sahiplik", { enum: ["SIRKET", "KISISEL"] }).notNull(),
  officeId: smallint("office_id"),
  sertifikaParmakizi: text("sertifika_parmakizi").notNull(),
  kayitZamani: tz("kayit_zamani").notNull(),
  aktif: boolean("aktif").notNull(),
});

export const agentEvents = pgTable(
  "agent_events",
  {
    id: bigserial("id", { mode: "number" }).notNull(),
    eventUuid: uuid("event_uuid").notNull(),
    employeeId: uuid("employee_id").notNull(),
    deviceId: uuid("device_id").notNull(),
    tip: text("tip", { enum: AGENT_EVENT_TYPES }).notNull(),
    cihazZamani: tz("cihaz_zamani").notNull(),
    sunucuZamani: tz("sunucu_zamani").notNull().default(sql`now()`),
    officeId: smallint("office_id"),
    agEslesti: boolean("ag_eslesti"),
    saatSapmasi: boolean("saat_sapmasi").notNull().default(false),
    gecikmeli: boolean("gecikmeli").notNull().default(false),
    zamanDogrulandi: boolean("zaman_dogrulandi").notNull().default(false),
    bildirilenZaman: tz("bildirilen_zaman"),
  },
  (t) => [primaryKey({ columns: [t.id, t.sunucuZamani] })],
);

export const agentEventIds = pgTable(
  "agent_event_ids",
  {
    deviceId: uuid("device_id").notNull(),
    eventUuid: uuid("event_uuid").notNull(),
  },
  (t) => [primaryKey({ columns: [t.deviceId, t.eventUuid] })],
);

export const calendarEvents = pgTable("calendar_events", {
  id: uuid("id").primaryKey(),
  employeeId: uuid("employee_id").notNull(),
  hariciId: text("harici_id").notNull(),
  kaynak: text("kaynak", { enum: ["ajan", "ekyp"] }).notNull(),
  baslangic: tz("baslangic").notNull(),
  bitis: tz("bitis"),
});
