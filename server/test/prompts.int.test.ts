/**
 * Sabah planı ve akşam raporu pencere ipuçları (sunucu karar verir). Sabit bir gün ve `now` ile.
 * TEST_DATABASE_URL tanımlı değilse atlanır; veritabanı sıfırlanır.
 */
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { windowPrompts } from "../src/agent/prompts.js";
import { createDb, type Db } from "../src/db/client.js";
import { migrate } from "../src/db/migrate.js";
import { zonedToUtc } from "../src/compute/tz.js";

const url = process.env.TEST_DATABASE_URL;
const GUN = "2026-11-25"; // Çarşamba
const at = (hhmm: string) => zonedToUtc(GUN, hhmm, "Europe/Istanbul").toISOString();

describe.skipIf(!url)("pencere ipuçları", () => {
  let pool: pg.Pool;
  let db: Db;
  const emp = randomUUID();
  const dev = randomUUID();

  const ev = async (tip: string, hhmm: string) => {
    await pool.query(
      `INSERT INTO agent_events (event_uuid, employee_id, device_id, tip, cihaz_zamani) VALUES ($1, $2, $3, $4, $5)`,
      [randomUUID(), emp, dev, tip, at(hhmm)],
    );
    return { tip, cihaz_zamani: at(hhmm) } as { tip: "UNLOCK"; cihaz_zamani: string };
  };
  const prompts = (batch: { tip: "UNLOCK"; cihaz_zamani: string }[], now: string) => windowPrompts(db, emp, dev, batch, new Date(at(now)));

  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: url });
    await admin.connect();
    await admin.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await admin.end();
    await migrate(url!, () => {});
    pool = new pg.Pool({ connectionString: url });
    db = createDb(pool);
    await pool.query(`INSERT INTO employees (id, crm_personel_id, mesai_baslangic, mesai_bitis) VALUES ($1, 'CRM-1', '09:00', '18:00')`, [emp]);
  });
  beforeEach(async () => {
    await pool.query(`DELETE FROM agent_events`);
    await pool.query(`DELETE FROM daily_plans`);
    await pool.query(`DELETE FROM holidays`);
  });
  afterAll(async () => {
    await pool?.end();
  });

  it("günün ilk açılışında plan girilmemişse PLAN ister", async () => {
    const e = await ev("UNLOCK", "08:50");
    expect(await prompts([e], "08:51")).toEqual([{ tur: "PLAN", tarih: GUN }]);
  });

  it("günün sonraki açılışlarında ya da plan girilmişse istemez", async () => {
    await ev("UNLOCK", "08:50");
    const later = await ev("UNLOCK", "10:30");
    expect(await prompts([later], "10:31")).toEqual([]);

    await pool.query(`DELETE FROM agent_events`);
    await pool.query(`INSERT INTO daily_plans (id, employee_id, is_gunu, plan_zamani) VALUES ($1, $2, $3, now())`, [randomUUID(), emp, GUN]);
    expect(await prompts([await ev("UNLOCK", "08:50")], "08:51")).toEqual([]);
  });

  it("mesai sonrası 15 dk'dan uzun kilitten dönüşte RAPOR ister", async () => {
    await ev("UNLOCK", "08:50");
    await ev("LOCK", "18:10");
    const u = await ev("UNLOCK", "18:40");
    expect(await prompts([u], "18:41")).toEqual([{ tur: "RAPOR", tarih: GUN }]);
  });

  it("kısa kilit, mesai içi kilit ve onaylanmış rapor için istemez", async () => {
    await ev("UNLOCK", "08:50");
    await ev("LOCK", "18:10");
    expect(await prompts([await ev("UNLOCK", "18:20")], "18:21")).toEqual([]);
    await ev("LOCK", "16:00");
    expect(await prompts([await ev("UNLOCK", "16:40")], "16:41")).toEqual([]);

    await pool.query(`INSERT INTO daily_plans (id, employee_id, is_gunu, onaylandi) VALUES ($1, $2, $3, true)`, [randomUUID(), emp, GUN]);
    await ev("LOCK", "19:00");
    expect(await prompts([await ev("UNLOCK", "19:30")], "19:31")).toEqual([]);
  });

  it("resmi tatilde ve eski (geç gelen) olaylarda pencere açılmaz", async () => {
    await pool.query(`INSERT INTO holidays (id, tarih, ad, tur) VALUES ($1, $2, 'Tatil', 'RESMI')`, [randomUUID(), GUN]);
    expect(await prompts([await ev("UNLOCK", "08:50")], "08:51")).toEqual([]);
    await pool.query(`DELETE FROM holidays`);
    // Olay dünün: bugün 26 Kasım iken gelirse sayılmaz.
    const e = await ev("UNLOCK", "08:50");
    expect(await windowPrompts(db, emp, dev, [e], new Date(zonedToUtc("2026-11-26", "09:00", "Europe/Istanbul")))).toEqual([]);
  });
});
