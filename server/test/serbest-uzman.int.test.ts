/**
 * SynergyHub 1. aşama (0047_calisma_turu.sql): çalışma türü ve şehir. Serbest uzman (SERBEST) izlenmez:
 * masaüstü ajanını kaydedemez; mesaisi, mola hakkı, vardiyası, izni, günlük hesabı, istisnası ve izin hak
 * edişi yoktur; ekip ekranlarında (canlı durum, planlar, puantaj) görünmez.
 * TEST_DATABASE_URL tanımlı değilse atlanır; veritabanı sıfırlanır.
 */
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { CompanyPool, createDb } from "../src/db/client.js";
import { migrate } from "../src/db/migrate.js";
import { employeeDayExceptions } from "../src/compute/day-exceptions.js";
import { addDays, businessDayOf } from "../src/compute/tz.js";
import { runDailyCompute } from "../src/jobs/daily-compute.js";
import { submitLeave } from "../src/routes/leave.js";
import { HttpError } from "../src/http-error.js";
import { createTestAuth, makeCsr, registerDevice, type TestAuth } from "./helpers/auth.js";

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)("Serbest uzman (SynergyHub 1. aşama)", () => {
  let pool: pg.Pool;
  let db: ReturnType<typeof createDb>;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let auth: TestAuth;
  const id = { gm: randomUUID(), tam: randomUUID(), serbest: randomUUID() };
  const birim = { sirket: randomUUID(), pod: randomUUID() };
  const bugun = businessDayOf(new Date(), "Europe/Istanbul");

  const call = async (kim: string, method: "GET" | "POST" | "PATCH" | "PUT", path: string, payload?: unknown) =>
    app.inject({
      method,
      url: `/api/v1${path}`,
      headers: { authorization: `Bearer ${await auth.userToken(kim)}` },
      ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
    });

  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: url });
    await admin.connect();
    await admin.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await admin.end();
    await migrate(url!, () => {});
    pool = new CompanyPool({ connectionString: url });
    db = createDb(pool);
    await pool.query(
      `INSERT INTO employees (id, crm_personel_id, ad_soyad, eposta, mesai_baslangic, mesai_bitis, ise_giris) VALUES
         ($1, 'P-GM', 'Genel Müdür', 'gm@firma.test', '09:00', '18:00', '2020-01-06'),
         ($2, 'P-TAM', 'Tam Zamanlı', 'tam@firma.test', '09:00', '18:00', '2020-01-06')`,
      [id.gm, id.tam],
    );
    await pool.query(
      `INSERT INTO employees (id, crm_personel_id, ad_soyad, eposta, calisma_turu, sehir, ise_giris)
       VALUES ($1, 'P-SERBEST', 'Serbest Uzman', 'serbest@firma.test', 'SERBEST', 'Ankara', '2020-01-06')`,
      [id.serbest],
    );
    await pool.query(
      `INSERT INTO org_units (id, crm_birim_id, ad, tur, ust_birim_id, yonetici_id) VALUES
         ($1, 'S', 'Şirket', 'SIRKET', NULL, $3), ($2, 'POD', 'Yazılım Pod', 'EKIP', $1, NULL)`,
      [birim.sirket, birim.pod, id.gm],
    );
    for (const k of [id.gm, id.tam, id.serbest]) {
      await pool.query(`INSERT INTO unit_memberships (employee_id, unit_id, baslangic) VALUES ($1, $2, '2020-01-06')`, [k, birim.pod]);
    }
    auth = await createTestAuth();
    app = await buildApp(db, { logger: false }, { userAuth: auth.userAuth, agentAuth: auth.agentAuth });
  });

  afterAll(async () => {
    await app?.close();
    await pool?.end();
  });

  it("işe alırken serbest uzmanın mesaisi ve mola hakkı yok sayılır; tür ve şehir kaydedilir", async () => {
    const r = await call("P-GM", "POST", "/manage/employees", {
      ad_soyad: "Boston Uzmanı",
      eposta: "boston@firma.test",
      birim_id: birim.pod,
      calisma_turu: "SERBEST",
      sehir: "Boston",
      ulke: "US",
      saat_dilimi: "America/New_York",
      gunluk_mola_dk: 30,
    });
    expect(r.statusCode, r.body).toBe(201);
    expect(r.json()).toMatchObject({
      calisma_turu: "SERBEST",
      sehir: "Boston",
      mesai_baslangic: null,
      mesai_bitis: null,
      gunluk_mola_dk: null,
      esnek_mesai: false,
    });
    const ben = (await call(r.json().crm_personel_id, "GET", "/manage/me")).json();
    expect(ben.calisma_turu).toBe("SERBEST");
    expect((await call("P-GM", "GET", "/manage/me")).json().calisma_turu).toBe("TAM_ZAMANLI");

    // Varsayılan tür tam zamanlıdır; mesai varsayılanı kalır.
    const t = await call("P-GM", "POST", "/manage/employees", { ad_soyad: "Berlin Lideri", eposta: "berlin@firma.test", birim_id: birim.pod, sehir: "Berlin", saat_dilimi: "Europe/Berlin", ulke: "DE" });
    expect(t.json()).toMatchObject({ calisma_turu: "TAM_ZAMANLI", sehir: "Berlin", mesai_baslangic: "09:00" });
  });

  it("serbest uzmana mesai ya da mola verilemez", async () => {
    expect((await call("P-GM", "PATCH", `/manage/employees/${id.serbest}`, { mesai_baslangic: "09:00", mesai_bitis: "18:00" })).statusCode).toBe(400);
    expect((await call("P-GM", "PATCH", `/manage/employees/${id.serbest}`, { gunluk_mola_dk: 20 })).statusCode).toBe(400);
    expect((await call("P-GM", "PATCH", `/manage/employees/${id.serbest}`, { esnek_mesai: true })).statusCode).toBe(400);
    const r = await call("P-GM", "PATCH", `/manage/employees/${id.serbest}`, { sehir: "İstanbul" });
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json().sehir).toBe("İstanbul");
  });

  it("serbest uzman masaüstü uygulamasını kaydedemez", async () => {
    const r = await app.inject({
      method: "POST",
      url: "/api/v1/agent/register",
      headers: { authorization: `Bearer ${await auth.agentToken("P-SERBEST")}` },
      payload: { csr: await makeCsr(), platform: "linux", sahiplik: "KISISEL" },
    });
    expect(r.statusCode).toBe(403);
    expect(r.json().kod).toBe("SERBEST_UZMAN");
    expect((await pool.query(`SELECT 1 FROM devices WHERE employee_id = $1`, [id.serbest])).rowCount).toBe(0);
  });

  it("cihazı olan kişi serbest yapılamaz; geçişte mesai, mola ve ileri vardiyalar silinir", async () => {
    const cihaz = await registerDevice(app, auth, "P-TAM");
    await pool.query(`UPDATE employees SET gunluk_mola_dk = 45 WHERE id = $1`, [id.tam]);
    const red = await call("P-GM", "PATCH", `/manage/employees/${id.tam}`, { calisma_turu: "SERBEST" });
    expect(red.statusCode).toBe(409);
    expect(red.json().hata).toContain("Cihazlar");

    await pool.query(`UPDATE devices SET aktif = false, silinme_zamani = now() WHERE id = $1`, [cihaz.deviceId]);
    const sablon = (await pool.query(`INSERT INTO shift_templates (ad, baslangic, bitis) VALUES ('Sabah', '08:00', '16:00') RETURNING id`)).rows[0].id;
    await pool.query(
      `INSERT INTO shift_assignments (employee_id, tarih, shift_id) VALUES ($1, $2, $4), ($1, $3, $4)`,
      [id.tam, addDays(bugun, -3), addDays(bugun, 2), sablon],
    );
    // Panel boş mesai alanlarını da gönderir: aynı sütun iki kez atanmamalı.
    const r = await call("P-GM", "PATCH", `/manage/employees/${id.tam}`, { calisma_turu: "SERBEST", mesai_baslangic: null, mesai_bitis: null, gunluk_mola_dk: null, esnek_mesai: false });
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json()).toMatchObject({ calisma_turu: "SERBEST", mesai_baslangic: null, mesai_bitis: null, gunluk_mola_dk: null });
    const kalan = await pool.query(`SELECT tarih::text FROM shift_assignments WHERE employee_id = $1`, [id.tam]);
    expect(kalan.rows.map((x) => x.tarih)).toEqual([addDays(bugun, -3)]);

    // Geri dönüş: yeniden tam zamanlı, mesaiyle.
    const geri = await call("P-GM", "PATCH", `/manage/employees/${id.tam}`, { calisma_turu: "TAM_ZAMANLI", mesai_baslangic: "09:00", mesai_bitis: "18:00" });
    expect(geri.statusCode, geri.body).toBe(200);
    expect(geri.json()).toMatchObject({ calisma_turu: "TAM_ZAMANLI", mesai_baslangic: "09:00" });
    const denetim = await pool.query(`SELECT ayrinti FROM audit_log WHERE islem = 'PERSONEL_DUZENLE' AND hedef = $1 ORDER BY id`, [`employee:${id.tam}`]);
    expect(denetim.rows.at(-2)!.ayrinti).toMatchObject({ yeni: { calisma_turu: "SERBEST" }, onceki: { calisma_turu: "TAM_ZAMANLI" } });
  });

  it("vardiya listesinde görünmez, vardiya atanamaz, izin talebi giremez", async () => {
    const liste = (await call("P-GM", "GET", `/manage/shifts?from=${bugun}&gun=1`)).json();
    expect(liste.kisiler.map((k: { employee_id: string }) => k.employee_id)).not.toContain(id.serbest);
    expect(liste.kisiler.map((k: { employee_id: string }) => k.employee_id)).toContain(id.tam);
    const atama = await call("P-GM", "PUT", "/manage/shifts", { employee_ids: [id.serbest], tarihler: [bugun], islem: "IZIN" });
    expect(atama.statusCode).toBe(400);
    expect(atama.json().hata).toContain("Serbest uzmana ve pazarlamacıya vardiya atanmaz");

    const izin = submitLeave(db, id.serbest, { id: randomUUID(), leave_type_id: 1, aralik: { kapsam: "GUN", baslangic: bugun, bitis: bugun } } as never);
    await expect(izin).rejects.toBeInstanceOf(HttpError);
    await expect(izin).rejects.toThrow("Serbest uzmanlar izin talebi girmez");
  });

  it("günlük hesap, istisna ve izin hak edişi serbest uzmanda yapılmaz", async () => {
    await runDailyCompute(db, new Date());
    const ozet = async (e: string) => Number((await pool.query(`SELECT count(*) FROM daily_summaries WHERE employee_id = $1`, [e])).rows[0].count);
    expect(await ozet(id.serbest)).toBe(0);
    expect(await ozet(id.gm)).toBeGreaterThan(0);
    const hak = async (e: string) => Number((await pool.query(`SELECT count(*) FROM leave_balances WHERE employee_id = $1 AND hareket = 'HAK_EDIS'`, [e])).rows[0].count);
    expect(await hak(id.serbest)).toBe(0);
    expect(await hak(id.gm)).toBeGreaterThan(0);
    // Mesaisi olmayan, plan girmeyen serbest uzman için bile istisna yok (tam zamanlıda "plan yok" çıkardı).
    expect(await employeeDayExceptions(db, id.serbest, addDays(bugun, -1), new Date())).toEqual([]);
  });

  it("ekip ekranlarında görünmez: canlı durum, ekip planları, istisnalar", async () => {
    const icerir = async (path: string) => {
      const r = await call("P-GM", "GET", path);
      expect(r.statusCode, `${path}: ${r.body}`).toBe(200);
      return { serbest: r.body.includes(id.serbest), tam: r.body.includes(id.tam) };
    };
    expect(await icerir("/presence/live")).toEqual({ serbest: false, tam: true });
    expect(await icerir(`/plans?tarih=${bugun}&ekip=POD`)).toEqual({ serbest: false, tam: true });
    expect((await icerir(`/exceptions?tarih=${addDays(bugun, -1)}&ekip=POD`)).serbest).toBe(false);
  });

  it("tam zamanlıya dönenin izin kıdemi geçiş gününden sayılır; önceki tam zamanlı yılları korunur", async () => {
    const kidem = async (e: string) => (await pool.query(`SELECT izin_kidem_baslangic::text AS k FROM employees WHERE id = $1`, [e])).rows[0].k;
    const hak = async (e: string) => Number((await pool.query(`SELECT count(*) FROM leave_balances WHERE employee_id = $1 AND hareket = 'HAK_EDIS'`, [e])).rows[0].count);
    // Hiç tam zamanlı olmamış serbest uzman: 2020'den beri serbestti, kıdemi bugün başlar, geriye dönük hak ediş yok.
    const r = await call("P-GM", "PATCH", `/manage/employees/${id.serbest}`, { calisma_turu: "TAM_ZAMANLI", mesai_baslangic: "09:00", mesai_bitis: "18:00" });
    expect(r.statusCode, r.body).toBe(200);
    expect(await kidem(id.serbest)).toBe(bugun);
    await runDailyCompute(db, new Date());
    expect(await hak(id.serbest)).toBe(0);

    // Tam zamanlı yılları dolmuş biri serbest olup geri dönerse dolan yılları kalır, sonraki yıl bugünden bir yıl sonra dolar.
    const once = await hak(id.gm);
    expect(once).toBeGreaterThan(0);
    expect((await call("P-GM", "PATCH", `/manage/employees/${id.gm}`, { calisma_turu: "SERBEST", mesai_baslangic: null, mesai_bitis: null })).statusCode).toBe(200);
    expect((await call("P-GM", "PATCH", `/manage/employees/${id.gm}`, { calisma_turu: "TAM_ZAMANLI", mesai_baslangic: "09:00", mesai_bitis: "18:00" })).statusCode).toBe(200);
    expect(await kidem(id.gm)).toBe(`${Number(bugun.slice(0, 4)) - once}${bugun.slice(4)}`);
    await runDailyCompute(db, new Date());
    expect(await hak(id.gm)).toBe(once);
  });
});
