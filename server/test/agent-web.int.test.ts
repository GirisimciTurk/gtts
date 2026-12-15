/**
 * Masaüstünden web rotaları (/agent/web/..., auth/device-user.ts): kişiyi cihaz sertifikası ve ajan token'ı belirler,
 * yetki ve kurallar web rotalarınınkiyle aynıdır. TEST_DATABASE_URL tanımlı değilse atlanır; veritabanı sıfırlanır.
 */
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { CompanyPool, createDb } from "../src/db/client.js";
import { migrate } from "../src/db/migrate.js";
import { CERT_HEADER, createTestAuth, registerDevice, type RegisteredDevice, type TestAuth } from "./helpers/auth.js";

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)("masaüstünden web rotaları", () => {
  let pool: pg.Pool;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let auth: TestAuth;
  const kisiler = ["ali", "ayse", "lider", "can", "ik"] as const;
  const id = Object.fromEntries(kisiler.map((k) => [k, randomUUID()])) as Record<(typeof kisiler)[number], string>;
  const birim = { sirket: randomUUID(), a: randomUUID(), b: randomUUID() };
  const saha = randomUUID();
  const cihaz = {} as Record<"ali" | "lider" | "can" | "ik", RegisteredDevice>;

  const call = (d: RegisteredDevice, method: "GET" | "POST", path: string, payload?: object) =>
    app.inject({ method, url: `/api/v1/agent/web${path}`, headers: d.headers, ...(payload ? { payload } : {}) });

  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: url });
    await admin.connect();
    await admin.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await admin.end();
    await migrate(url!, () => {});
    pool = new CompanyPool({ connectionString: url });
    await pool.query(`INSERT INTO offices (id, ad) VALUES (1, 'Merkez')`);
    for (const k of kisiler) {
      await pool.query(
        `INSERT INTO employees (id, crm_personel_id, ad_soyad, office_id, mesai_baslangic, mesai_bitis) VALUES ($1, $2, $3, 1, '09:00', '18:00')`,
        [id[k], k, k],
      );
    }
    await pool.query(
      `INSERT INTO org_units (id, ad, tur, ust_birim_id, yonetici_id) VALUES
         ($1, 'Şirket', 'SIRKET', NULL, NULL), ($2, 'Ekip A', 'EKIP', $1, $4), ($3, 'Ekip B', 'EKIP', $1, NULL)`,
      [birim.sirket, birim.a, birim.b, id.lider],
    );
    const uyelik: [string, string][] = [[id.ali, birim.a], [id.ayse, birim.a], [id.lider, birim.a], [id.can, birim.b], [id.ik, birim.sirket]];
    for (const [e, u] of uyelik) await pool.query(`INSERT INTO unit_memberships (employee_id, unit_id, baslangic) VALUES ($1, $2, '2026-01-01')`, [e, u]);
    await pool.query(
      `INSERT INTO field_days (id, employee_id, planlanan, crm_musteri_id, not_metni, durum)
       VALUES ($1, $2, '[2026-11-25T06:00Z,2026-11-25T15:00Z)', 'M-1', 'Kurulum', 'BEKLIYOR')`,
      [saha, id.ali],
    );
    auth = await createTestAuth();
    app = await buildApp(createDb(pool), { logger: false }, { userAuth: auth.userAuth, agentAuth: auth.agentAuth });
    for (const k of ["ali", "lider", "can"] as const) cihaz[k] = await registerDevice(app, auth, k);
    // İK rolü web'de olduğu gibi ajan token'ındaki rollerden gelir.
    const ik = await registerDevice(app, auth, "ik");
    cihaz.ik = { ...ik, headers: { ...ik.headers, authorization: `Bearer ${await auth.agentToken("ik", { roller: ["IK"] })}` } };
  });

  afterAll(async () => {
    await app?.close();
    await pool?.end();
  });

  it("cihaz sertifikası ve ajan token'ı ister; web token'ı tek başına yetmez", async () => {
    const web = await app.inject({
      method: "GET",
      url: "/api/v1/agent/web/presence/live",
      headers: { authorization: `Bearer ${await auth.userToken("ali")}` },
    });
    expect(web.statusCode).toBe(401);
    const sertifikasiz = await app.inject({
      method: "GET",
      url: "/api/v1/agent/web/presence/live",
      headers: { authorization: cihaz.ali.headers.authorization },
    });
    expect(sertifikasiz.statusCode).toBe(401);
    // Başkasının token'ı bu cihazla kullanılamaz.
    const baskasi = await app.inject({
      method: "GET",
      url: "/api/v1/agent/web/presence/live",
      headers: { [CERT_HEADER]: cihaz.ali.headers[CERT_HEADER], authorization: `Bearer ${await auth.agentToken("can")}` },
    });
    expect(baskasi.statusCode).toBe(403);
  });

  it("onay kuyruğu: yöneticiye düşen talep görünür, çalışan kendi talebini kuyrukta görmez", async () => {
    const lider = await call(cihaz.lider, "GET", "/field-days?bekleyen=true");
    expect(lider.statusCode).toBe(200);
    expect(lider.json().saha_gunleri).toEqual([expect.objectContaining({ id: saha, karar_verebilir: true })]);
    expect((await call(cihaz.ali, "GET", "/field-days?bekleyen=true")).json().saha_gunleri).toEqual([]);
    expect((await call(cihaz.can, "GET", "/field-days?bekleyen=true")).json().saha_gunleri).toEqual([]);
  });

  it("karar web kurallarıyla verilir: yetkisiz 403, ret gerekçe ister, onay yöneticiyi yazar", async () => {
    expect((await call(cihaz.ali, "POST", `/field-days/${saha}/decision`, { karar: "ONAYLA" })).statusCode).toBe(403);
    expect((await call(cihaz.can, "POST", `/field-days/${saha}/decision`, { karar: "ONAYLA" })).statusCode).toBe(403);
    expect((await call(cihaz.lider, "POST", `/field-days/${saha}/decision`, { karar: "REDDET" })).statusCode).toBe(400);
    const res = await call(cihaz.lider, "POST", `/field-days/${saha}/decision`, { karar: "ONAYLA", gerekce: "Tamam" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ id: saha, durum: "ONAYLANDI", onaylayan: id.lider });
    const { rows } = await pool.query(`SELECT yapan, islem FROM audit_log WHERE hedef = $1`, [`field_day:${saha}`]);
    expect(rows).toEqual([{ yapan: id.lider, islem: "SAHA_ONAY" }]);
  });

  it("canlı durum görünürlüğü hiyerarşiden ve token rollerinden hesaplanır", async () => {
    const gorunen = async (d: RegisteredDevice) =>
      ((await call(d, "GET", "/presence/live")).json().kisiler as { employee_id: string }[]).map((k) => k.employee_id).sort();
    expect(await gorunen(cihaz.ali)).toEqual([id.ali, id.ayse, id.lider].sort());
    expect(await gorunen(cihaz.can)).toEqual([id.can]);
    expect(await gorunen(cihaz.ik)).toEqual(Object.values(id).sort());
  });

  it("ana ekran: sorular okunur ve yanıtlanır, açık görev ilanları görünür; anonim soru masaüstünden sorulmaz", async () => {
    const soru = await call(cihaz.ali, "POST", "/questions", { baslik: "Yazıcı hangi katta?", metin: "", anonim: false });
    expect(soru.statusCode, soru.body).toBe(201);
    const soruId = soru.json().soru.id as string;
    expect((await call(cihaz.can, "GET", "/questions?durum=yanitsiz&limit=3")).json().sorular).toEqual([expect.objectContaining({ id: soruId, benim: false })]);
    const yanit = await call(cihaz.can, "POST", `/questions/${soruId}/answers`, { metin: "İkinci katta, mutfağın yanında" });
    expect(yanit.statusCode, yanit.body).toBe(201);
    expect((await call(cihaz.ali, "GET", `/questions/${soruId}`)).json().yanitlar).toEqual([
      expect.objectContaining({ id: yanit.json().id, yazan: expect.objectContaining({ employee_id: id.can }) }),
    ]);
    // Cihaz bağlantısı bilgisayarın görülme anını tutar: anonim soru masaüstünden ne sorulur ne izlenir.
    const once = (await pool.query(`SELECT count(*) FROM questions`)).rows[0].count;
    expect((await call(cihaz.ali, "POST", "/questions", { baslik: "Maaşlar ne zaman?", metin: "", anonim: true })).statusCode).toBe(400);
    expect((await call(cihaz.ali, "POST", "/questions/mine", { anahtarlar: ["x".repeat(43)] })).statusCode).toBe(400);
    expect((await call(cihaz.ali, "POST", `/questions/${soruId}/accept`, { yanit_id: yanit.json().id, anahtar: "x".repeat(43) })).statusCode).toBe(400);
    expect((await pool.query(`SELECT count(*) FROM questions`)).rows[0].count).toBe(once);

    const ilan = randomUUID();
    const yayin = await call(cihaz.lider, "POST", "/bounties", { id: ilan, baslik: "Arşivi taşı", aciklama: "", story_point: 3, odul: 100, para_birimi: "USD" });
    expect(yayin.statusCode, yayin.body).toBe(201);
    // Tam zamanlı da üstlenir (12 Aralık 2026): masaüstündeki “Üstlen”.
    expect((await call(cihaz.ali, "GET", "/bounties?liste=ACIK&limit=3")).json().ilanlar).toEqual([expect.objectContaining({ id: ilan, ustlenebilir: true })]);
    const al = await call(cihaz.ali, "POST", `/bounties/${ilan}/claim`);
    expect(al.statusCode, al.body).toBe(200);
    expect(al.json()).toMatchObject({ durum: "ALINDI", benim: true });
    expect((await call(cihaz.ali, "GET", "/achievements/hall")).json().rozet).toEqual({ yildiz: null, mvp: null });
  });

  it("OpenAPI belgesine ikinci kez yazılmaz", async () => {
    const doc = app.swagger() as { paths: Record<string, unknown> };
    expect(Object.keys(doc.paths).some((p) => p.includes("/agent/web"))).toBe(false);
    expect(Object.keys(doc.paths)).toContain("/presence/live");
  });
});
