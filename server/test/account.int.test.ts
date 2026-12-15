/**
 * Hesabım (GET /me/account, GET /agent/account), gerçek PostgreSQL'e karşı. TEST_DATABASE_URL yoksa atlanır.
 */
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AccountResponse } from "@gtts/api";
import { buildApp } from "../src/app.js";
import { CompanyPool, createDb } from "../src/db/client.js";
import { migrate } from "../src/db/migrate.js";
import { createTestAuth, registerDevice, type RegisteredDevice, type TestAuth } from "./helpers/auth.js";
import { openCollection } from "./helpers/toplama.js";

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)("hesabım", () => {
  let pool: pg.Pool;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let auth: TestAuth;
  let laptop: RegisteredDevice;
  let eski: RegisteredDevice;
  let baskasi: RegisteredDevice;
  const ayse = randomUUID();
  const mehmet = randomUUID();

  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: url });
    await admin.connect();
    await admin.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await admin.end();
    await migrate(url!, () => {});

    pool = new CompanyPool({ connectionString: url });
    await pool.query(`INSERT INTO offices (id, kod, ad, ag_gecidi_maclari) VALUES (1, 'ANK', 'Ankara Ofis', '{aa:bb:cc:dd:ee:ff}')`);
    await pool.query(
      `INSERT INTO employees (id, crm_personel_id, ad_soyad, eposta, office_id) VALUES
         ($1, 'P-0001', 'Ayşe Yılmaz', 'ayse@ornek.com', 1), ($2, 'P-0002', 'Mehmet Kaya', NULL, NULL)`,
      [ayse, mehmet],
    );
    const ekip = randomUUID();
    const eskiEkip = randomUUID();
    await pool.query(`INSERT INTO org_units (id, ad, tur) VALUES ($1, 'Destek', 'EKIP'), ($2, 'Satış', 'EKIP')`, [ekip, eskiEkip]);
    await pool.query(
      `INSERT INTO unit_memberships (employee_id, unit_id, baslangic, bitis) VALUES ($1, $3, '2025-01-01', '2026-01-01'), ($1, $2, '2026-01-01', NULL)`,
      [ayse, ekip, eskiEkip],
    );
    auth = await createTestAuth();
    app = await buildApp(createDb(pool), { logger: false }, { userAuth: auth.userAuth, agentAuth: auth.agentAuth, webPanelUrl: "https://crm.ornek.com/hesabim" });
    await openCollection(pool);
    eski = await registerDevice(app, auth, "P-0001", { cihaz_adi: "eski-masa", platform: "windows" });
    laptop = await registerDevice(app, auth, "P-0001", { cihaz_adi: "dizustu" });
    baskasi = await registerDevice(app, auth, "P-0002", { cihaz_adi: "mehmet-pc" });
    await pool.query(`UPDATE devices SET silinme_zamani = now(), aktif = false WHERE id = $1`, [eski.deviceId]);
  });

  afterAll(async () => {
    await app?.close();
    await pool?.end();
  });

  const heartbeat = (d: RegisteredDevice, mac?: string) =>
    app.inject({
      method: "POST",
      url: "/api/v1/agent/events",
      headers: d.headers,
      payload: {
        device_id: d.deviceId,
        gonderim_zamani: new Date().toISOString(),
        ...(mac ? { ag_gecidi_mac: mac } : {}),
        events: [{ event_uuid: randomUUID(), tip: "HEARTBEAT", cihaz_zamani: new Date().toISOString() }],
      },
    });

  it("ajan: bilgisayarın kayıtlı olduğu kişi, birimleri, cihazları ve bu cihaz", async () => {
    const res = await app.inject({ method: "GET", url: "/api/v1/agent/account", headers: laptop.headers });
    expect(res.statusCode).toBe(200);
    const body = res.json() as AccountResponse;
    expect(body).toMatchObject({
      employee_id: ayse,
      crm_personel_id: "P-0001",
      ad_soyad: "Ayşe Yılmaz",
      eposta: "ayse@ornek.com",
      ofis: { kod: "ANK", ad: "Ankara Ofis" },
      birimler: [{ ad: "Destek" }],
      bu_cihaz: laptop.deviceId,
      baglanti_ip: "127.0.0.1",
      // Masaüstü penceresi kişinin web hesabına bağlantı koyar (WEB_PANEL_URL).
      web_panel: "https://crm.ornek.com/hesabim",
      ag: null,
    });
    // Silinen cihaz da listelenir (sonda); başkasının cihazı yok.
    expect(body.cihazlar.map((c) => [c.cihaz_adi, c.durum])).toEqual([
      ["dizustu", "AKTIF"],
      ["eski-masa", "SILINDI"],
    ]);
  });

  it("ajanın bildirdiği ağ geçidi gösterilir ve ofis ağıyla karşılaştırılır", async () => {
    expect((await heartbeat(laptop, "AA:BB:CC:DD:EE:FF")).statusCode).toBe(202);
    const ofiste = (await app.inject({ method: "GET", url: "/api/v1/agent/account", headers: laptop.headers })).json() as AccountResponse;
    expect(ofiste.ag).toMatchObject({ ag_gecidi_mac: "aa:bb:cc:dd:ee:ff", ofis_agi: true });

    expect((await heartbeat(laptop, "11:22:33:44:55:66")).statusCode).toBe(202);
    const evde = (await app.inject({ method: "GET", url: "/api/v1/agent/account", headers: laptop.headers })).json() as AccountResponse;
    expect(evde.ag).toMatchObject({ ag_gecidi_mac: "11:22:33:44:55:66", ofis_agi: false });

    // Ofisi olmayan kişide eşleşme bilinmez.
    expect((await heartbeat(baskasi, "11:22:33:44:55:66")).statusCode).toBe(202);
    const m = (await app.inject({ method: "GET", url: "/api/v1/agent/account", headers: baskasi.headers })).json() as AccountResponse;
    expect(m).toMatchObject({ crm_personel_id: "P-0002", ofis: null, birimler: [], ag: { ofis_agi: null } });
    expect(m.cihazlar.map((c) => c.cihaz_adi)).toEqual(["mehmet-pc"]);
  });

  it("panel: kişi yalnızca kendi hesabını görür; bu_cihaz boştur", async () => {
    const token = await auth.userToken("P-0002");
    // Caddy istemcinin adresini X-Forwarded-For'un sonuna yazar; öndeki girdiler istemcinin kendi başlığıdır.
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/me/account",
      headers: { authorization: `Bearer ${token}`, "x-forwarded-for": "10.9.9.9, 203.0.113.7" },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      employee_id: mehmet,
      bu_cihaz: null,
      baglanti_ip: "203.0.113.7",
      cihazlar: [{ cihaz_adi: "mehmet-pc", platform: "linux" }],
    });
    expect((await app.inject({ method: "GET", url: "/api/v1/me/account" })).statusCode).toBe(401);
  });
});
