/**
 * Fazla çalışma onayı: biten haftada 45 saati aşan süre onaylayanın kuyruğuna düşer; tam, kısmi onay
 * ve ret; hesap değişince yeniden bekler; puantaja onaylanan süre yazılır. TEST_DATABASE_URL yoksa atlanır.
 */
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { CompanyPool, createDb } from "../src/db/client.js";
import { migrate } from "../src/db/migrate.js";
import { createTestAuth, type TestAuth } from "./helpers/auth.js";

const url = process.env.TEST_DATABASE_URL;
const SAAT = 3600;

describe.skipIf(!url)("fazla çalışma onayı", () => {
  let pool: pg.Pool;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let auth: TestAuth;
  const id = { gm: randomUUID(), lider: randomUUID(), ali: randomUUID(), veli: randomUUID(), ik: randomUUID() };
  const birim = { sirket: randomUUID(), ekip: randomUUID() };

  const call = async (kim: keyof typeof id, method: "GET" | "POST", path: string, body?: object, roller: string[] = []) =>
    app.inject({
      method,
      url: `/api/v1${path}`,
      headers: { authorization: `Bearer ${await auth.userToken(kim, { roller })}` },
      ...(body ? { payload: body } : {}),
    });

  async function hafta(kim: string, pazartesi: string, gunlukSaat: number) {
    for (let i = 0; i < 5; i++) {
      const d = new Date(`${pazartesi}T00:00:00Z`);
      d.setUTCDate(d.getUTCDate() + i);
      await pool.query(
        `INSERT INTO daily_summaries (employee_id, is_gunu, gun_durumu, net_calisma_sn, beklenen_sn, tatil_calismasi_sn, aciklanmamis_sn, gunluk_sinir_asildi)
         VALUES ($1, $2, 'NORMAL', $3, ${9 * SAAT}, 0, 0, false)
         ON CONFLICT (employee_id, is_gunu) DO UPDATE SET net_calisma_sn = EXCLUDED.net_calisma_sn`,
        [kim, d.toISOString().slice(0, 10), gunlukSaat * SAAT],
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
    for (const k of Object.keys(id) as (keyof typeof id)[]) {
      await pool.query(`INSERT INTO employees (id, crm_personel_id, ad_soyad, ulke, saat_dilimi) VALUES ($1, $2, $3, 'TR', 'Europe/Istanbul')`, [id[k], k, k]);
    }
    await pool.query(
      `INSERT INTO org_units (id, ad, tur, ust_birim_id, yonetici_id) VALUES ($1, 'Şirket', 'SIRKET', NULL, $3), ($2, 'Ekip', 'EKIP', $1, $4)`,
      [birim.sirket, birim.ekip, id.gm, id.lider],
    );
    for (const [e, u] of [[id.gm, birim.sirket], [id.ik, birim.sirket], [id.lider, birim.ekip], [id.ali, birim.ekip], [id.veli, birim.ekip]] as const) {
      await pool.query(`INSERT INTO unit_memberships (employee_id, unit_id, baslangic) VALUES ($1, $2, '2026-01-01')`, [e, u]);
    }
    await hafta(id.ali, "2026-11-02", 10); // 50 sa → 5 sa fazla
    await hafta(id.veli, "2026-11-02", 9); // 45 sa → fazla yok
    await hafta(id.lider, "2026-11-09", 11); // 55 sa → 10 sa fazla; onaylayanı genel müdür
    await hafta(id.gm, "2026-11-09", 10); // genel müdürün fazlası İK'ya düşer

    auth = await createTestAuth();
    app = await buildApp(createDb(pool), { logger: false }, { userAuth: auth.userAuth });
  });

  afterAll(async () => {
    await app?.close();
    await pool?.end();
  });

  const range = "from=2026-11-01&to=2026-11-30";

  it("biten haftanın fazlası doğrudan yöneticinin kuyruğuna; genel müdürünkü İK'ya", async () => {
    const lider = (await call("lider", "GET", `/overtime?bekleyen=true&${range}`)).json().haftalar;
    expect(lider).toHaveLength(1);
    expect(lider[0]).toMatchObject({ calisan: { employee_id: id.ali }, hafta: "2026-11-02", fazla_sn: 5 * SAAT, karar: null, bekliyor: true, karar_verebilir: true });
    const gm = (await call("gm", "GET", `/overtime?bekleyen=true&${range}`)).json().haftalar;
    expect(gm.map((h: { calisan: { employee_id: string } }) => h.calisan.employee_id)).toEqual([id.lider]);
    const ik = (await call("ik", "GET", `/overtime?bekleyen=true&${range}`, undefined, ["IK"])).json().haftalar;
    expect(ik.map((h: { calisan: { employee_id: string } }) => h.calisan.employee_id)).toEqual([id.gm]);
    expect((await call("veli", "GET", `/overtime?bekleyen=true&${range}`)).json().haftalar).toEqual([]);
    // Kendi haftaları.
    expect((await call("ali", "GET", `/overtime?${range}`)).json().haftalar).toHaveLength(1);
  });

  it("karar: yetkisiz ve bitmemiş hafta reddedilir; kısmi onay gerekçe ister", async () => {
    const karar = { employee_id: id.ali, hafta: "2026-11-02", karar: "ONAYLA" };
    expect((await call("veli", "POST", "/overtime/decision", karar)).statusCode).toBe(403);
    expect((await call("ali", "POST", "/overtime/decision", karar)).statusCode).toBe(403);
    expect((await call("lider", "POST", "/overtime/decision", { ...karar, hafta: "2026-11-03" })).statusCode).toBe(400);
    expect((await call("lider", "POST", "/overtime/decision", { ...karar, karar: "REDDET" })).statusCode).toBe(400);
    expect((await call("lider", "POST", "/overtime/decision", { ...karar, onaylanan_sn: 6 * SAAT })).statusCode).toBe(400);
    expect((await call("lider", "POST", "/overtime/decision", { ...karar, onaylanan_sn: 3 * SAAT })).statusCode).toBe(400);
    const ok = await call("lider", "POST", "/overtime/decision", { ...karar, onaylanan_sn: 3 * SAAT, gerekce: "2 saat plansız" });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ bekliyor: false, karar: { durum: "ONAYLANDI", hesaplanan_sn: 5 * SAAT, onaylanan_sn: 3 * SAAT, karar_veren: "lider" } });
    expect((await call("lider", "GET", `/overtime?bekleyen=true&${range}`)).json().haftalar).toEqual([]);
    const { rows } = await pool.query(`SELECT yapan, islem, ayrinti->>'onaylanan_sn' AS sn FROM audit_log WHERE islem LIKE 'FAZLA_CALISMA%'`);
    expect(rows).toEqual([{ yapan: id.lider, islem: "FAZLA_CALISMA_ONAY", sn: String(3 * SAAT) }]);
  });

  it("puantaj onaylanan süreyi verir; hesap değişince hafta yeniden bekler", async () => {
    const payroll = async () =>
      (await call("ik", "GET", "/crm-reports/payroll?ay=2026-11", undefined, ["IK"])).json().kisiler.find((k: { employee_id: string }) => k.employee_id === id.ali);
    let ali = await payroll();
    expect(ali.haftalar[0]).toMatchObject({ hafta_baslangic: "2026-11-02", fazla_sn: 5 * SAAT, onayli_fazla_sn: 3 * SAAT, onay_bekliyor: false });
    expect(ali.toplam).toMatchObject({ haftalik_fazla_sn: 5 * SAAT, onayli_fazla_sn: 3 * SAAT, onay_bekleyen_hafta: 0 });

    // Onaylı bir düzeltme haftayı 2 saat azalttı: onaylanan, yeni hesabı aşamaz; hafta yeniden bekler.
    await hafta(id.ali, "2026-11-02", 9.4);
    ali = await payroll();
    expect(ali.haftalar[0]).toMatchObject({ fazla_sn: 2 * SAAT, onayli_fazla_sn: 2 * SAAT, onay_bekliyor: true });
    const kuyruk = (await call("lider", "GET", `/overtime?bekleyen=true&${range}`)).json().haftalar;
    expect(kuyruk[0]).toMatchObject({ fazla_sn: 2 * SAAT, bekliyor: true, karar: { hesaplanan_sn: 5 * SAAT } });
    const red = await call("lider", "POST", "/overtime/decision", { employee_id: id.ali, hafta: "2026-11-02", karar: "REDDET", gerekce: "Onaysız çalışma" });
    expect(red.json()).toMatchObject({ bekliyor: false, karar: { durum: "REDDEDILDI", hesaplanan_sn: 2 * SAAT, onaylanan_sn: 0 } });
    expect((await payroll()).toplam).toMatchObject({ onayli_fazla_sn: 0, onay_bekleyen_hafta: 0 });
  });
});
