/**
 * Sabah planı ve akşam raporu pencere ipuçları (sunucu karar verir). Sabit bir gün ve `now` ile.
 * TEST_DATABASE_URL tanımlı değilse atlanır; veritabanı sıfırlanır.
 */
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { AgentEventType } from "@gtts/api";
import { windowPrompts } from "../src/agent/prompts.js";
import { CompanyPool, createDb, type Db } from "../src/db/client.js";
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

  type Olay = { tip: AgentEventType; cihaz_zamani: string };
  const ev = async (tip: AgentEventType, hhmm: string): Promise<Olay> => {
    await pool.query(
      `INSERT INTO agent_events (event_uuid, employee_id, device_id, tip, cihaz_zamani) VALUES ($1, $2, $3, $4, $5)`,
      [randomUUID(), emp, dev, tip, at(hhmm)],
    );
    return { tip, cihaz_zamani: at(hhmm) };
  };
  const prompts = (batch: Olay[], now: string) => windowPrompts(db, emp, dev, batch, new Date(at(now)));

  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: url });
    await admin.connect();
    await admin.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await admin.end();
    await migrate(url!, () => {});
    pool = new CompanyPool({ connectionString: url });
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

  it("kilit dönüşünde önceki kilit yalnızca bu çalışanın bu cihazdaki olaylarından aranır", async () => {
    // Aynı cihaz kimliğiyle başka bir çalışanın kilidi (eski kayıt) sayılmaz.
    await ev("UNLOCK", "08:50");
    await pool.query(
      `INSERT INTO agent_events (event_uuid, employee_id, device_id, tip, cihaz_zamani) VALUES ($1, $2, $3, 'LOCK', $4)`,
      [randomUUID(), randomUUID(), dev, at("18:05")],
    );
    expect(await prompts([await ev("UNLOCK", "18:40")], "18:41")).toEqual([]);
  });

  describe("mesai bitince ilk HEARTBEAT (“Bugün ne başardın?”)", () => {
    const planla = (onaylandi = false) =>
      pool.query(`INSERT INTO daily_plans (id, employee_id, is_gunu, plan_zamani, onaylandi) VALUES ($1, $2, $3, now(), $4)`, [
        randomUUID(),
        emp,
        GUN,
        onaylandi,
      ]);

    it("mesai bitişinden sonraki ilk nabızda RAPOR ister, öncesinde ve sonrakilerde istemez", async () => {
      await planla();
      await ev("UNLOCK", "08:50");
      expect(await prompts([await ev("HEARTBEAT", "17:57")], "17:57")).toEqual([]);
      expect(await prompts([await ev("HEARTBEAT", "18:02")], "18:02")).toEqual([{ tur: "RAPOR", tarih: GUN }]);
      expect(await prompts([await ev("HEARTBEAT", "18:07")], "18:07")).toEqual([]);
    });

    it("aynı partide birden çok nabız gelirse bir kez ister", async () => {
      await planla();
      const batch = [await ev("HEARTBEAT", "18:35"), await ev("HEARTBEAT", "18:45")];
      expect(await prompts(batch, "18:46")).toEqual([{ tur: "RAPOR", tarih: GUN }]);
    });

    it("sabah planı girilmemiş olsa da ister; rapor onaylanmışsa istemez", async () => {
      expect(await prompts([await ev("HEARTBEAT", "18:02")], "18:02")).toEqual([{ tur: "RAPOR", tarih: GUN }]);
      await pool.query(`DELETE FROM agent_events`);
      await planla(true);
      expect(await prompts([await ev("HEARTBEAT", "18:31")], "18:31")).toEqual([]);
    });

    it("mesai bitişi olmayan çalışana istemez", async () => {
      await pool.query(`UPDATE employees SET mesai_bitis = NULL, mesai_baslangic = NULL WHERE id = $1`, [emp]);
      try {
        await planla();
        expect(await prompts([await ev("HEARTBEAT", "18:31")], "18:31")).toEqual([]);
      } finally {
        await pool.query(`UPDATE employees SET mesai_baslangic = '09:00', mesai_bitis = '18:00' WHERE id = $1`, [emp]);
      }
    });

    it("kilitten dönüş zaten RAPOR istediyse ikinci kez eklemez", async () => {
      await planla();
      await ev("LOCK", "18:10");
      const batch = [await ev("UNLOCK", "18:40"), await ev("HEARTBEAT", "18:41")];
      expect(await prompts(batch, "18:42")).toEqual([{ tur: "RAPOR", tarih: GUN }]);
    });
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
