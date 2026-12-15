/**
 * Ekip kartları (/plans): ekip arkadaşı süresiz, yönetici zinciri sürelerle; "plan yok" durumu.
 * TEST_DATABASE_URL tanımlı değilse atlanır; veritabanı sıfırlanır.
 */
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { CompanyPool, createDb } from "../src/db/client.js";
import { migrate } from "../src/db/migrate.js";
import { createTestAuth, type TestAuth } from "./helpers/auth.js";

const url = process.env.TEST_DATABASE_URL;
const GUN = "2026-11-25"; // Çarşamba

describe.skipIf(!url)("GET /plans", () => {
  let pool: pg.Pool;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let auth: TestAuth;
  const id = { ali: randomUUID(), ayse: randomUUID(), can: randomUUID(), mudur: randomUUID(), dept: randomUUID(), a: randomUUID(), b: randomUUID() };
  const gorev = randomUUID();

  const plans = async (kim: string, query: string) =>
    app.inject({ method: "GET", url: `/api/v1/plans?${query}`, headers: { authorization: `Bearer ${await auth.userToken(kim)}` } });

  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: url });
    await admin.connect();
    await admin.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await admin.end();
    await migrate(url!, () => {});
    pool = new CompanyPool({ connectionString: url });
    for (const [k, crm, ad] of [["ali", "P-ALI", "Ali"], ["ayse", "P-AYSE", "Ayşe"], ["can", "P-CAN", "Can"], ["mudur", "P-MUDUR", "Müdür"]] as const) {
      await pool.query(`INSERT INTO employees (id, crm_personel_id, ad_soyad, mesai_baslangic, mesai_bitis) VALUES ($1, $2, $3, '09:00', '18:00')`, [id[k], crm, ad]);
    }
    await pool.query(
      `INSERT INTO org_units (id, crm_birim_id, ad, tur, ust_birim_id, yonetici_id) VALUES
         ($1, 'B-DEPT', 'Yazılım', 'DEPARTMAN', NULL, $4), ($2, 'B-A', 'Ekip A', 'EKIP', $1, NULL), ($3, 'B-B', 'Ekip B', 'EKIP', $1, NULL)`,
      [id.dept, id.a, id.b, id.mudur],
    );
    await pool.query(
      `INSERT INTO unit_memberships (employee_id, unit_id, baslangic) VALUES ($1, $3, '2026-01-01'), ($2, $3, '2026-01-01'), ($4, $5, '2026-01-01'), ($6, $7, '2026-01-01')`,
      [id.ali, id.ayse, id.a, id.can, id.b, id.mudur, id.dept],
    );
    await pool.query(`INSERT INTO tasks (id, atanan_id, olusturan_id, baslik) VALUES ($1, $2, $3, 'Teklif hazırla')`, [gorev, id.ayse, id.mudur]);
    const plan = randomUUID();
    await pool.query(
      `INSERT INTO daily_plans (id, employee_id, is_gunu, plan_notu, yarin_notu, basarilar, plan_zamani, rapor_zamani) VALUES ($1, $2, $3, 'Müşteri günü', 'Fiyatı sor', ARRAY['Teklifin ilk taslağını çıkardım'], '2026-11-25T06:00Z', '2026-11-25T15:30Z')`,
      [plan, id.ayse, GUN],
    );
    await pool.query(`INSERT INTO daily_plan_items (plan_id, task_id, planli, durum, bloke_nedeni) VALUES ($1, $2, true, 'BLOKE', 'Fiyat bekleniyor')`, [plan, gorev]);
    await pool.query(
      `INSERT INTO time_entries (employee_id, is_gunu, baslangic, bitis, kategori, task_id) VALUES ($1, $2, '2026-11-25T07:00Z', '2026-11-25T08:00Z', 'GOREV', $3)`,
      [id.ayse, GUN, gorev],
    );
    await pool.query(
      `INSERT INTO daily_summaries (employee_id, is_gunu, gun_durumu, net_calisma_sn, gorev_orani, aciklanmamis_sn) VALUES ($1, $2, 'NORMAL', 28800, 0.125, 600)`,
      [id.ayse, GUN],
    );
    auth = await createTestAuth();
    app = await buildApp(createDb(pool), { logger: false }, { userAuth: auth.userAuth });
  });

  afterAll(async () => {
    await app?.close();
    await pool?.end();
  });

  it("ekip arkadaşı kendi ekibinin kartlarını süreler olmadan görür; plan girmeyen 'plan yok'", async () => {
    const res = await plans("P-ALI", `tarih=${GUN}`);
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.ekip).toEqual({ crm_birim_id: "B-A", ad: "Ekip A" });
    expect(body.kartlar.map((k: { crm_personel_id: string }) => k.crm_personel_id)).toEqual(["P-ALI", "P-AYSE"]);
    const [ali, ayse] = body.kartlar;
    expect(ali).toMatchObject({ plan_durumu: "PLAN_YOK", rapor_girildi: false, basarilar: [], gorevler: [], sureler: null });
    expect(ayse).toEqual({
      employee_id: id.ayse,
      crm_personel_id: "P-AYSE",
      ad_soyad: "Ayşe",
      plan_durumu: "GIRILDI",
      rapor_girildi: true,
      plan_notu: "Müşteri günü",
      yarin_notu: "Fiyatı sor",
      basarilar: ["Teklifin ilk taslağını çıkardım"],
      gorevler: [{ task_id: gorev, baslik: "Teklif hazırla", gorev_durumu: "ACIK", planli: true, durum: "BLOKE", bloke_nedeni: "Fiyat bekleniyor", sure_sn: null }],
      sureler: null,
    });
  });

  it("yönetici zinciri süreleri görür; departman verilince alt ekipler dahil", async () => {
    const res = await plans("P-MUDUR", `tarih=${GUN}&ekip=B-A`);
    const ayse = res.json().kartlar.find((k: { crm_personel_id: string }) => k.crm_personel_id === "P-AYSE");
    expect(ayse.gorevler[0].sure_sn).toBe(3600);
    expect(ayse.sureler).toEqual({ net_calisma_sn: 28800, gorev_orani: 0.125, aciklanmamis_sn: 600 });
    const dept = await plans("P-MUDUR", `tarih=${GUN}&ekip=B-DEPT`);
    expect(dept.json().kartlar.map((k: { crm_personel_id: string }) => k.crm_personel_id).sort()).toEqual(["P-ALI", "P-AYSE", "P-CAN", "P-MUDUR"]);
  });

  it("başka ekibin kartları 403, bilinmeyen ekip 404", async () => {
    expect((await plans("P-CAN", `tarih=${GUN}&ekip=B-A`)).statusCode).toBe(403);
    expect((await plans("P-ALI", `tarih=${GUN}&ekip=B-B`)).statusCode).toBe(403);
    expect((await plans("P-ALI", `tarih=${GUN}&ekip=B-YOK`)).statusCode).toBe(404);
  });

  it("hafta tatilinde plan beklenmez; 11:00'dan önce bekleniyor", async () => {
    const haftaSonu = (await plans("P-ALI", "tarih=2026-11-28")).json();
    expect(haftaSonu.kartlar.every((k: { plan_durumu: string }) => k.plan_durumu === "BEKLENMIYOR")).toBe(true);
    const gelecek = (await plans("P-ALI", "tarih=2027-01-06")).json();
    expect(gelecek.kartlar.every((k: { plan_durumu: string }) => k.plan_durumu === "BEKLENIYOR")).toBe(true);
  });
});
