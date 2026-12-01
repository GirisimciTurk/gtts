/**
 * Günlük istisnalar (/exceptions): kim kimi hangi türlerle görür. TEST_DATABASE_URL tanımlı değilse
 * atlanır; veritabanı sıfırlanır.
 */
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { createDb } from "../src/db/client.js";
import { migrate } from "../src/db/migrate.js";
import { createTestAuth, type TestAuth } from "./helpers/auth.js";

const url = process.env.TEST_DATABASE_URL;
const GUN = "2026-11-25"; // Çarşamba; yerel = UTC+3

describe.skipIf(!url)("GET /exceptions", () => {
  let pool: pg.Pool;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let auth: TestAuth;
  const id = { ali: randomUUID(), ayse: randomUUID(), lider: randomUUID(), ik: randomUUID(), a: randomUUID() };
  const device = randomUUID();

  const get = async (kim: string, query: string, claims?: Record<string, unknown>) =>
    app.inject({ method: "GET", url: `/api/v1/exceptions?${query}`, headers: { authorization: `Bearer ${await auth.userToken(kim, claims)}` } });

  /** Yerel saat SS:DD → o günün UTC anı. */
  const at = (hhmm: string) => {
    const [h, m] = hhmm.split(":").map(Number);
    return new Date(Date.UTC(2026, 10, 25, h! - 3, m!));
  };
  async function olay(employee: string, tip: string, hhmm: string, agEslesti: boolean | null = true) {
    await pool.query(
      `INSERT INTO agent_events (event_uuid, employee_id, device_id, tip, cihaz_zamani, office_id, ag_eslesti) VALUES ($1, $2, $3, $4, $5, 1, $6)`,
      [randomUUID(), employee, device, tip, at(hhmm), agEslesti],
    );
  }
  async function aktif(employee: string, from: string, to: string, agEslesti = true) {
    for (let t = at(from).getTime() + 5 * 60_000; t < at(to).getTime(); t += 5 * 60_000) {
      await pool.query(
        `INSERT INTO agent_events (event_uuid, employee_id, device_id, tip, cihaz_zamani, office_id, ag_eslesti) VALUES ($1, $2, $3, 'HEARTBEAT', $4, 1, $5)`,
        [randomUUID(), employee, device, new Date(t), agEslesti],
      );
    }
  }

  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: url });
    await admin.connect();
    await admin.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await admin.end();
    await migrate(url!, () => {});
    pool = new pg.Pool({ connectionString: url });
    await pool.query(`INSERT INTO offices (id, ad, kod) VALUES (1, 'İstanbul', 'IST')`);
    for (const [k, ad] of [["ali", "Ali"], ["ayse", "Ayşe"], ["lider", "Lider"], ["ik", "İK"]] as const) {
      await pool.query(`INSERT INTO employees (id, crm_personel_id, ad_soyad, mesai_baslangic, mesai_bitis, office_id) VALUES ($1, $2, $3, '09:00', '18:00', 1)`, [id[k], k, ad]);
    }
    await pool.query(`INSERT INTO org_units (id, crm_birim_id, ad, tur, yonetici_id) VALUES ($1, 'B-A', 'Ekip A', 'EKIP', $2)`, [id.a, id.lider]);
    for (const e of [id.ali, id.ayse, id.lider]) await pool.query(`INSERT INTO unit_memberships (employee_id, unit_id, baslangic) VALUES ($1, $2, '2026-01-01')`, [e, id.a]);

    // Ali: 09:40 geldi, 17:00 çıktı, plan yok, bir kez farklı ağ.
    await olay(id.ali, "UNLOCK", "09:40");
    await aktif(id.ali, "09:40", "17:00");
    await olay(id.ali, "LOCK", "17:00", false);
    // Ayşe: zamanında, planlı; öğleden sonra izinli → 13:00 çıkış erken değil.
    await olay(id.ayse, "UNLOCK", "08:55");
    await aktif(id.ayse, "08:55", "13:00");
    await olay(id.ayse, "LOCK", "13:00");
    await pool.query(`INSERT INTO daily_plans (id, employee_id, is_gunu, plan_zamani) VALUES ($1, $2, $3, $4)`, [randomUUID(), id.ayse, GUN, at("09:00")]);
    await pool.query(`INSERT INTO leave_types (id, ad, birim, bakiyeden_duser) VALUES (1, 'Saatlik izin', 'SAAT', false)`);
    await pool.query(
      `INSERT INTO leave_requests (id, employee_id, leave_type_id, baslangic, bitis, durum, talep_eden) VALUES ($1, $2, 1, $3, $4, 'ONAYLANDI', $2)`,
      [randomUUID(), id.ayse, at("13:00"), at("18:00")],
    );

    auth = await createTestAuth();
    app = await buildApp(createDb(pool), { logger: false }, { userAuth: auth.userAuth });
  });

  afterAll(async () => {
    await app?.close();
    await pool?.end();
  });

  const ozet = (body: { istisnalar: { calisan: { crm_personel_id: string }; tur: string }[] }) =>
    body.istisnalar.map((e) => `${e.calisan.crm_personel_id}:${e.tur}`).sort();

  it("yönetici bütün türleri görür; izinli saatler uyarı üretmez", async () => {
    const res = await get("lider", `tarih=${GUN}`);
    expect(res.statusCode).toBe(200);
    expect(ozet(res.json())).toEqual(["ali:ERKEN_CIKMA", "ali:FARKLI_AG", "ali:GEC_GELME", "ali:PLAN_YOK"]);
    const gec = res.json().istisnalar.find((e: { tur: string }) => e.tur === "GEC_GELME");
    expect(gec).toMatchObject({ beklenen: at("09:00").toISOString(), gerceklesen: at("09:40").toISOString() });
  });

  it("İK yalnızca geç gelme, erken çıkma ve yasal sınırları görür", async () => {
    const res = await get("ik", `tarih=${GUN}`, { roller: ["IK"] });
    expect(ozet(res.json())).toEqual(["ali:ERKEN_CIKMA", "ali:GEC_GELME"]);
  });

  it("çalışan ekip arkadaşının istisnasını görmez; gelecek gün 400, bilinmeyen ekip 404", async () => {
    expect((await get("ayse", `tarih=${GUN}`)).json().istisnalar).toEqual([]);
    expect((await get("lider", "tarih=2099-01-01")).statusCode).toBe(400);
    expect((await get("lider", `tarih=${GUN}&ekip=B-YOK`)).statusCode).toBe(404);
    expect(ozet((await get("lider", `tarih=${GUN}&ekip=B-A`)).json())).toHaveLength(4);
  });
});
