/**
 * Günlük istisnalar (/exceptions): kim kimi hangi türlerle görür. TEST_DATABASE_URL tanımlı değilse
 * atlanır; veritabanı sıfırlanır.
 */
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { CompanyPool, createDb } from "../src/db/client.js";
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
    pool = new CompanyPool({ connectionString: url });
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
        await pool.query(
      `INSERT INTO leave_requests (id, employee_id, leave_type_id, baslangic, bitis, durum, talep_eden) VALUES ($1, $2, 3, $3, $4, 'ONAYLANDI', $2)`,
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

  it("toplu okunan girdiler kişiye göre: kendi saat dilimindeki ajan durdurma, saha günü, birimden mola hakkı, yıllık fazla çalışma", async () => {
    const b = randomUUID();
    const k = { can: randomUUID(), john: randomUUID(), deniz: randomUUID() };
    await pool.query(`INSERT INTO org_units (id, crm_birim_id, ad, tur, yonetici_id, gunluk_mola_dk) VALUES ($1, 'B-B', 'Ekip B', 'EKIP', $2, 30)`, [b, id.lider]);
    for (const [ad, tz, ulke] of [["can", "Europe/Istanbul", "TR"], ["john", "America/New_York", "US"], ["deniz", "Europe/Istanbul", "TR"]] as const) {
      await pool.query(
        `INSERT INTO employees (id, crm_personel_id, ad_soyad, mesai_baslangic, mesai_bitis, office_id, saat_dilimi, ulke) VALUES ($1, $2, $2, '09:00', '18:00', 1, $3, $4)`,
        [k[ad], ad, tz, ulke],
      );
      await pool.query(`INSERT INTO unit_memberships (employee_id, unit_id, baslangic) VALUES ($1, $2, '2026-01-01')`, [k[ad], b]);
      await pool.query(`INSERT INTO daily_plans (id, employee_id, is_gunu, plan_zamani) VALUES ($1, $2, $3, $4)`, [randomUUID(), k[ad], GUN, at("08:00")]);
    }
    // Can: 12:00–13:00 mola (birimin hakkı 30 dk), çıkışta farklı ağ.
    await olay(k.can, "UNLOCK", "09:00");
    await aktif(k.can, "09:00", "12:00");
    await olay(k.can, "LOCK", "12:00");
    await pool.query(`INSERT INTO classifications (employee_id, aralik, kategori, kaynak) VALUES ($1, tstzrange($2, $3), 'MOLA', 'MOLA_PENCERESI')`, [
      k.can,
      at("12:00"),
      at("13:00"),
    ]);
    await olay(k.can, "UNLOCK", "13:00");
    await aktif(k.can, "13:00", "18:00");
    await olay(k.can, "LOCK", "18:00", false);
    // John (New York): ajan yerel 22:00'de durdu; İstanbul'un iş gününe göre ertesi güne düşer.
    await pool.query(
      `INSERT INTO agent_events (event_uuid, employee_id, device_id, tip, cihaz_zamani, office_id) VALUES ($1, $2, $3, 'AGENT_STOP', '2026-11-26T03:00:00Z', 1)`,
      [randomUUID(), k.john, device],
    );
    // Deniz: sahada (farklı ağ uyarısı yok); yılın 10 haftasında 70'er saat → 250 saat fazla çalışma.
    await pool.query(`INSERT INTO field_days (id, employee_id, planlanan, durum) VALUES ($1, $2, tstzrange($3, $4), 'ONAYLANDI')`, [
      randomUUID(),
      k.deniz,
      at("09:00"),
      at("18:00"),
    ]);
    await olay(k.deniz, "LOCK", "10:00", false);
    for (let h = 0; h < 10; h++) {
      const pzt = new Date(Date.UTC(2026, 8, 7 + 7 * h)).toISOString().slice(0, 10);
      await pool.query(`INSERT INTO daily_summaries (employee_id, is_gunu, gun_durumu, net_calisma_sn) VALUES ($1, $2, 'NORMAL', $3)`, [k.deniz, pzt, 70 * 3600]);
    }

    const res = (await get("lider", `tarih=${GUN}&ekip=B-B`)).json();
    expect(ozet(res)).toEqual(["can:FARKLI_AG", "can:MOLA_ASIMI", "deniz:YILLIK_TAVAN", "john:AJAN_DURDURMA"]);
    const tur = (t: string) => res.istisnalar.find((e: { tur: string }) => e.tur === t);
    expect(tur("MOLA_ASIMI")).toMatchObject({ deger: 3600, esik: 1800 });
    expect(tur("YILLIK_TAVAN")).toMatchObject({ deger: 250 * 3600, esik: 220 * 3600 });
    expect(tur("AJAN_DURDURMA")).toMatchObject({ deger: 1 });
    expect(ozet((await get("ik", `tarih=${GUN}&ekip=B-B`, { roller: ["IK"] })).json())).toEqual(["deniz:YILLIK_TAVAN"]);
  });
});
