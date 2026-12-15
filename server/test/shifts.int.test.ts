/**
 * Vardiyalar: şablon kuralları, yetki, atama ve gün hesabına etkisi (beklenen mesai, izin düşümü,
 * yeniden hesap kuyruğu); esnek mesaide geç gelme / erken çıkma aranmaz. TEST_DATABASE_URL yoksa atlanır.
 */
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { CompanyPool, createDb, type Db } from "../src/db/client.js";
import { migrate } from "../src/db/migrate.js";
import { loadDayCalendar, loadEmployee } from "../src/compute/recompute.js";
import { workdayShares } from "../src/compute/holidays.js";
import { businessDayWindow } from "../src/compute/tz.js";
import { dayExceptions } from "../src/compute/exceptions.js";
import { createTestAuth, type TestAuth } from "./helpers/auth.js";

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)("vardiyalar", () => {
  let pool: pg.Pool;
  let db: Db;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let auth: TestAuth;
  const id = { gm: randomUUID(), planci: randomUUID(), ali: randomUUID(), veli: randomUUID() };
  const birim = { sirket: randomUUID(), ekip: randomUUID() };
  // 2026-11-07 Cumartesi, 2026-11-09 Pazartesi (geçmiş günler).
  const CMT = "2026-11-07";
  const PZT = "2026-11-09";

  const call = async (kim: keyof typeof id, method: "GET" | "POST" | "PATCH" | "PUT", path: string, body?: object) =>
    app.inject({
      method,
      url: `/api/v1${path}`,
      headers: { authorization: `Bearer ${await auth.userToken(kim)}` },
      ...(body ? { payload: body } : {}),
    });

  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: url });
    await admin.connect();
    await admin.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await admin.end();
    await migrate(url!, () => {});
    pool = new CompanyPool({ connectionString: url });
    for (const k of Object.keys(id) as (keyof typeof id)[]) {
      await pool.query(
        `INSERT INTO employees (id, crm_personel_id, ad_soyad, ulke, saat_dilimi, mesai_baslangic, mesai_bitis) VALUES ($1, $2, $3, 'TR', 'Europe/Istanbul', '09:00', '18:00')`,
        [id[k], k, k],
      );
    }
    await pool.query(
      `INSERT INTO org_units (id, ad, tur, ust_birim_id, yonetici_id) VALUES ($1, 'Şirket', 'SIRKET', NULL, $3), ($2, 'Depo', 'EKIP', $1, NULL)`,
      [birim.sirket, birim.ekip, id.gm],
    );
    for (const [e, u] of [[id.gm, birim.sirket], [id.planci, birim.ekip], [id.ali, birim.ekip], [id.veli, birim.ekip]] as const) {
      await pool.query(`INSERT INTO unit_memberships (employee_id, unit_id, baslangic) VALUES ($1, $2, '2026-01-01')`, [e, u]);
    }
    await pool.query(`INSERT INTO permission_assignments (employee_id, yetki, birim_id) VALUES ($1, 'MESAI_DUZENLE', $2), ($1, 'PERSONEL_GORUNTULE', $2)`, [
      id.planci,
      birim.ekip,
    ]);
    await pool.query(`INSERT INTO daily_summaries (employee_id, is_gunu, gun_durumu) VALUES ($1, $2, 'HAFTA_TATILI')`, [id.ali, CMT]);
    db = createDb(pool);
    auth = await createTestAuth();
    app = await buildApp(db, { logger: false }, { userAuth: auth.userAuth });
  });

  afterAll(async () => {
    await app?.close();
    await pool?.end();
  });

  let gece: string;

  it("şablon: yetki ve iş günü sınırları", async () => {
    expect((await call("ali", "POST", "/manage/shift-templates", { ad: "Gece", baslangic: "22:00", bitis: "04:00" })).statusCode).toBe(403);
    expect((await call("planci", "POST", "/manage/shift-templates", { ad: "Erken", baslangic: "04:00", bitis: "12:00" })).statusCode).toBe(400);
    expect((await call("planci", "POST", "/manage/shift-templates", { ad: "Gece", baslangic: "22:00", bitis: "06:00" })).statusCode).toBe(400);
    const r = await call("planci", "POST", "/manage/shift-templates", { ad: "Gece", baslangic: "22:00", bitis: "04:00" });
    expect(r.statusCode).toBe(201);
    gece = r.json().id;
    expect((await call("planci", "POST", "/manage/shift-templates", { ad: "Gece", baslangic: "20:00", bitis: "04:00" })).statusCode).toBe(409);
    expect((await call("veli", "GET", "/manage/shift-templates")).statusCode).toBe(403);
    expect((await call("planci", "GET", "/manage/shift-templates")).json().sablonlar).toHaveLength(1);
  });

  it("atama: kapsam, hafta sonuna vardiya ve vardiya izni hesaba yansır", async () => {
    expect((await call("veli", "PUT", "/manage/shifts", { employee_ids: [id.ali], tarihler: [CMT], islem: "VARDIYA", shift_id: gece })).statusCode).toBe(403);
    expect((await call("planci", "PUT", "/manage/shifts", { employee_ids: [id.gm], tarihler: [CMT], islem: "IZIN" })).statusCode).toBe(403);
    expect((await call("planci", "PUT", "/manage/shifts", { employee_ids: [id.ali], tarihler: [CMT], islem: "VARDIYA" })).statusCode).toBe(400);
    const ok = await call("planci", "PUT", "/manage/shifts", { employee_ids: [id.ali], tarihler: [CMT], islem: "VARDIYA", shift_id: gece });
    expect(ok.json()).toEqual({ degisen: 1 });
    expect((await call("planci", "PUT", "/manage/shifts", { employee_ids: [id.ali, id.veli], tarihler: [PZT], islem: "IZIN" })).json()).toEqual({ degisen: 2 });

    const emp = (await loadEmployee(db, id.ali))!;
    const cmt = (await loadDayCalendar(db, emp, CMT, businessDayWindow(CMT, emp.saatDilimi))).calendar;
    expect(cmt.gunDurumu).toBe("NORMAL");
    expect(cmt.mesai).toEqual({ baslangic: new Date("2026-11-07T19:00:00Z"), bitis: new Date("2026-11-08T01:00:00Z") });
    expect(cmt.beklenenMs).toBe(6 * 3600 * 1000);
    const pzt = (await loadDayCalendar(db, emp, PZT, businessDayWindow(PZT, emp.saatDilimi))).calendar;
    expect(pzt).toMatchObject({ gunDurumu: "HAFTA_TATILI", beklenenMs: 0 });
    // İzin düşümü: Cumartesi vardiyası 1 gün, Pazartesi vardiya izni 0, Salı varsayılan 1.
    expect([...(await workdayShares(db, emp, CMT, "2026-11-10")).values()]).toEqual([1, 0, 0, 1]);
    // Kapanmış gün yeniden hesaplanmak üzere kuyrukta.
    const { rows } = await pool.query(`SELECT is_gunu::text FROM recompute_queue WHERE employee_id = $1 ORDER BY is_gunu`, [id.ali]);
    expect(rows.map((r) => r.is_gunu)).toEqual([CMT, PZT]);

    const plan = (await call("planci", "GET", `/manage/shifts?from=${CMT}&gun=3`)).json();
    expect(plan.gunler).toEqual([CMT, "2026-11-08", PZT]);
    const ali = plan.kisiler.find((k: { employee_id: string }) => k.employee_id === id.ali);
    expect(ali).toMatchObject({ duzenleyebilir: true, atamalar: [{ tarih: CMT, shift_id: gece }, { tarih: PZT, shift_id: null }] });
    expect(plan.kisiler.find((k: { employee_id: string }) => k.employee_id === id.planci).duzenleyebilir).toBe(false);

    // Atamayı kaldırınca kişinin varsayılan mesaisi döner.
    expect((await call("planci", "PUT", "/manage/shifts", { employee_ids: [id.ali], tarihler: [PZT], islem: "VARSAYILAN" })).json()).toEqual({ degisen: 1 });
    expect((await loadDayCalendar(db, emp, PZT, businessDayWindow(PZT, emp.saatDilimi))).calendar.gunDurumu).toBe("NORMAL");
    const { rows: a } = await pool.query(`SELECT islem FROM audit_log WHERE islem LIKE 'VARDIYA%' ORDER BY id`);
    expect(a.map((r) => r.islem)).toEqual(["VARDIYA_SABLONU_EKLE", "VARDIYA_ATAMA", "VARDIYA_ATAMA", "VARDIYA_ATAMA"]);
  });

  it("pasif şablon atanamaz; esnek mesai personel kartında", async () => {
    expect((await call("planci", "PATCH", `/manage/shift-templates/${gece}`, { aktif: false })).json().aktif).toBe(false);
    expect((await call("planci", "PUT", "/manage/shifts", { employee_ids: [id.veli], tarihler: [CMT], islem: "VARDIYA", shift_id: gece })).statusCode).toBe(409);
    const r = await call("planci", "PATCH", `/manage/employees/${id.veli}`, { esnek_mesai: true });
    expect(r.statusCode).toBe(200);
    expect(r.json().esnek_mesai).toBe(true);
    expect((await loadEmployee(db, id.veli))!.esnek).toBe(true);
  });

  it("başka birimlerde de atanmış şablonun saatlerini yalnızca şirket genelinde yetkili değiştirir", async () => {
    const SALI = "2026-11-10";
    const sabah = (await call("planci", "POST", "/manage/shift-templates", { ad: "Sabah", baslangic: "07:00", bitis: "15:00" })).json().id;
    expect((await call("planci", "PUT", "/manage/shifts", { employee_ids: [id.veli], tarihler: [SALI], islem: "VARDIYA", shift_id: sabah })).json()).toEqual({ degisen: 1 });
    // Yalnızca kendi kapsamında atanmışken saatleri değiştirebilir.
    expect((await call("planci", "PATCH", `/manage/shift-templates/${sabah}`, { baslangic: "07:30" })).json().baslangic).toBe("07:30");

    // Genel müdür şablonu başka birimdeki birine de atar.
    const disari = randomUUID();
    const ofis = randomUUID();
    await pool.query(
      `INSERT INTO employees (id, crm_personel_id, ad_soyad, ulke, saat_dilimi, mesai_baslangic, mesai_bitis) VALUES ($1, 'disari', 'Dışarı', 'TR', 'Europe/Istanbul', '09:00', '18:00')`,
      [disari],
    );
    await pool.query(`INSERT INTO org_units (id, ad, tur, ust_birim_id) VALUES ($1, 'Ofis', 'EKIP', $2)`, [ofis, birim.sirket]);
    await pool.query(`INSERT INTO unit_memberships (employee_id, unit_id, baslangic) VALUES ($1, $2, '2026-01-01')`, [disari, ofis]);
    expect((await call("gm", "PUT", "/manage/shifts", { employee_ids: [disari], tarihler: [SALI], islem: "VARDIYA", shift_id: sabah })).json()).toEqual({ degisen: 1 });

    const red = await call("planci", "PATCH", `/manage/shift-templates/${sabah}`, { baslangic: "08:00", bitis: "16:00" });
    expect(red.statusCode).toBe(403);
    expect(red.json().hata).toContain("şirket genelinde");
    // Ad değişikliği hesabı etkilemez: kapsamlı yetki gerekmez.
    expect((await call("planci", "PATCH", `/manage/shift-templates/${sabah}`, { ad: "Sabahçı" })).json()).toMatchObject({ ad: "Sabahçı", baslangic: "07:30", bitis: "15:00" });
    // Genel müdür (şirket geneli) değiştirir; diğer birimin kapanmış günü de yeniden hesaplanır.
    await pool.query(`INSERT INTO daily_summaries (employee_id, is_gunu, gun_durumu) VALUES ($1, $2, 'NORMAL')`, [disari, SALI]);
    await pool.query(`DELETE FROM recompute_queue WHERE employee_id = $1`, [disari]);
    expect((await call("gm", "PATCH", `/manage/shift-templates/${sabah}`, { baslangic: "08:00", bitis: "16:00" })).json()).toMatchObject({ baslangic: "08:00", bitis: "16:00" });
    const { rows } = await pool.query(`SELECT is_gunu::text FROM recompute_queue WHERE employee_id = $1`, [disari]);
    expect(rows.map((r) => r.is_gunu)).toEqual([SALI]);
    const { rows: d } = await pool.query(`SELECT yapan FROM audit_log WHERE islem = 'VARDIYA_SABLONU_DUZENLE' AND hedef = $1 ORDER BY id`, [`shift_template:${sabah}`]);
    expect(d.map((r) => r.yapan)).toEqual([id.planci, id.planci, id.gm]);
  });

  it("esnek mesaide geç gelme ve erken çıkma aranmaz", () => {
    const base = {
      now: new Date("2026-11-10T20:00:00Z"),
      closed: true,
      expected: [{ baslangic: new Date("2026-11-10T06:00:00Z"), bitis: new Date("2026-11-10T15:00:00Z") }],
      gelis: new Date("2026-11-10T08:00:00Z"),
      cikis: new Date("2026-11-10T13:00:00Z"),
      tahminiCikis: false,
      devamEdiyor: false,
      aciklanmamisSn: 0,
      netCalismaSn: 5 * 3600,
      gunlukSinirAsildi: false,
      planGirildi: true,
      planDeadline: new Date("2026-11-10T08:00:00Z"),
      sahaGunu: false,
      farkliAgOlay: 0,
      ajanDurdurma: 0,
      molaSn: 0,
      molaHakkiSn: null,
      yillikFazlaSn: null,
    };
    expect(dayExceptions(base).map((e) => e.tur)).toEqual(["GEC_GELME", "ERKEN_CIKMA"]);
    expect(dayExceptions({ ...base, esnek: true })).toEqual([]);
  });
});
