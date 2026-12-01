/**
 * Gerçek PostgreSQL'e karşı entegrasyon testi. TEST_DATABASE_URL tanımlı değilse atlanır.
 * Örnek: TEST_DATABASE_URL=postgres://postgres:gtts@localhost:55432/gtts_test pnpm test
 * Veritabanı her çalıştırmada sıfırlanır; üretim veritabanını vermeyin.
 */
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { createDb } from "../src/db/client.js";
import { migrate } from "../src/db/migrate.js";

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)("POST /api/v1/agent/events", () => {
  let pool: pg.Pool;
  let app: Awaited<ReturnType<typeof buildApp>>;
  const employeeId = randomUUID();
  const deviceId = randomUUID();

  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: url });
    await admin.connect();
    await admin.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await admin.end();
    await migrate(url!, () => {});

    pool = new pg.Pool({ connectionString: url });
    await pool.query(
      `INSERT INTO offices (id, ad, ag_gecidi_maclari) VALUES (1, 'Merkez', '{aa:bb:cc:dd:ee:ff}')`,
    );
    await pool.query(`INSERT INTO employees (id, crm_personel_id) VALUES ($1, 'CRM-1')`, [employeeId]);
    await pool.query(
      `INSERT INTO devices (id, employee_id, platform, sahiplik, office_id, sertifika_parmakizi)
       VALUES ($1, $2, 'linux', 'SIRKET', 1, 'test')`,
      [deviceId, employeeId],
    );
    app = await buildApp(createDb(pool), { logger: false });
  });

  afterAll(async () => {
    await app?.close();
    await pool?.end();
  });

  const now = () => new Date().toISOString();
  const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString();

  it("olayları kabul eder ve tekrar gönderimde çift kayıt oluşturmaz", async () => {
    const events = [
      { event_uuid: randomUUID(), tip: "UNLOCK", cihaz_zamani: minutesAgo(40) },
      { event_uuid: randomUUID(), tip: "IDLE_START", cihaz_zamani: minutesAgo(30) },
      { event_uuid: randomUUID(), tip: "IDLE_END", cihaz_zamani: minutesAgo(5) },
    ];
    const payload = { device_id: deviceId, gonderim_zamani: now(), ag_gecidi_mac: "AA:BB:CC:DD:EE:FF", events };

    const first = await app.inject({ method: "POST", url: "/api/v1/agent/events", payload });
    expect(first.statusCode).toBe(202);
    const body = first.json();
    expect(body).toMatchObject({ kabul: 3, tekrar: 0, saat_sapmasi: false });
    expect(body.siniflandir).toHaveLength(1);

    const again = await app.inject({ method: "POST", url: "/api/v1/agent/events", payload });
    expect(again.json()).toMatchObject({ kabul: 0, tekrar: 3, siniflandir: [] });

    const { rows } = await pool.query(
      `SELECT count(*)::int AS n, bool_and(ag_eslesti) AS eslesti, bool_or(gecikmeli) AS gecikmeli
       FROM agent_events WHERE device_id = $1`,
      [deviceId],
    );
    expect(rows[0]).toEqual({ n: 3, eslesti: true, gecikmeli: true });
  });

  it("toplantıyla çakışan boşta kalma için mola penceresi istemez", async () => {
    await pool.query(
      `INSERT INTO calendar_events (id, employee_id, harici_id, kaynak, baslangic, bitis)
       VALUES ($1, $2, 'm1', 'ajan', now() - interval '25 minutes', now() - interval '5 minutes')`,
      [randomUUID(), employeeId],
    );
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/agent/events",
      payload: {
        device_id: deviceId,
        gonderim_zamani: now(),
        events: [
          { event_uuid: randomUUID(), tip: "LOCK", cihaz_zamani: minutesAgo(24) },
          { event_uuid: randomUUID(), tip: "UNLOCK", cihaz_zamani: minutesAgo(4) },
        ],
      },
    });
    expect(res.json()).toMatchObject({ kabul: 2, siniflandir: [] });
  });

  it("saat sapmasını gönderim anında ölçer", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/agent/events",
      payload: {
        device_id: deviceId,
        gonderim_zamani: minutesAgo(3),
        events: [{ event_uuid: randomUUID(), tip: "HEARTBEAT", cihaz_zamani: minutesAgo(3) }],
      },
    });
    expect(res.json()).toMatchObject({ kabul: 1, saat_sapmasi: true });
  });

  it("bilinmeyen cihazı reddeder, geçersiz gövdeyi 400 ile döner", async () => {
    const unknown = await app.inject({
      method: "POST",
      url: "/api/v1/agent/events",
      payload: {
        device_id: randomUUID(),
        gonderim_zamani: now(),
        events: [{ event_uuid: randomUUID(), tip: "HEARTBEAT", cihaz_zamani: now() }],
      },
    });
    expect(unknown.statusCode).toBe(404);

    const invalid = await app.inject({
      method: "POST",
      url: "/api/v1/agent/events",
      payload: { device_id: deviceId, gonderim_zamani: now(), events: [] },
    });
    expect(invalid.statusCode).toBe(400);
  });
});
