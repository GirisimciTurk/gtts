/**
 * Dış pazarlamacı (0056_pazarlama.sql, kullanıcı kararı 9 Aralık 2026), 1. aşama: pazarlamacı yalnızca kendi alanına,
 * Hakedişim'e, Hesabım'a ve bildirimlere girer, şirket içi yetkisi etkisizdir; izlenmez, görev kartı ve kupa almaz.
 * PAZARLAMA yetkisi olan satılan işler kataloğunu yönetir ve pazarlamacıyı satabileceği işlere eşler.
 * TEST_DATABASE_URL tanımlı değilse atlanır; veritabanı sıfırlanır.
 */
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { CompanyPool, createDb } from "../src/db/client.js";
import { migrate } from "../src/db/migrate.js";
import { appRolePool } from "./helpers/app-role.js";
import { createTestAuth, type TestAuth } from "./helpers/auth.js";

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)("Dış pazarlamacı: erişim, katalog ve eşleştirme", () => {
  let pool: pg.Pool;
  let appPool: pg.Pool;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let auth: TestAuth;
  const id = { pelin: randomUUID(), ayse: randomUUID(), mert: randomUUID(), john: randomUUID() };
  const birim = { sirket: randomUUID(), web: randomUUID() };
  let web = "";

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
    appPool = appRolePool(url!);
    await pool.query(
      `INSERT INTO employees (id, crm_personel_id, ad_soyad, eposta, sehir, saat_dilimi, calisma_turu, mesai_baslangic, mesai_bitis, aktif, ise_giris) VALUES
         ($1, 'P-PELIN', 'Pelin Genel', 'pelin@firma.test', 'İstanbul', 'Europe/Istanbul', 'TAM_ZAMANLI', '09:00', '18:00', true, '2020-01-06'),
         ($2, 'P-AYSE', 'Ayşe Web', 'ayse@firma.test', 'Ankara', 'Europe/Istanbul', 'TAM_ZAMANLI', '09:00', '18:00', true, '2020-01-06'),
         ($3, 'P-MERT', 'Mert Satış', 'mert@disari.test', 'İzmir', 'Europe/Istanbul', 'PAZARLAMACI', NULL, NULL, true, '2026-01-05'),
         ($4, 'P-JOHN', 'John', 'john@firma.test', 'Boston', 'America/New_York', 'SERBEST', NULL, NULL, true, '2020-01-06')`,
      [id.pelin, id.ayse, id.mert, id.john],
    );
    // Pelin şirket biriminin yöneticisi (genel müdür): her yetki, PAZARLAMA dahil.
    await pool.query(
      `INSERT INTO org_units (id, crm_birim_id, ad, tur, ust_birim_id, yonetici_id) VALUES
         ($1, 'B-SIRKET', 'Şirket', 'SIRKET', NULL, $3), ($2, 'B-WEB', 'Web Ekibi', 'EKIP', $1, $4)`,
      [birim.sirket, birim.web, id.pelin, id.ayse],
    );
    for (const k of ["ayse", "mert", "john"] as const) {
      await pool.query(`INSERT INTO unit_memberships (employee_id, unit_id, baslangic) VALUES ($1, $2, '2020-01-06')`, [id[k], birim.web]);
    }
    // Pazarlamacıya verilmiş şirket içi yetki etkisizdir.
    await pool.query(`INSERT INTO permission_assignments (employee_id, yetki, birim_id) VALUES ($1, 'PAZARLAMA', NULL), ($1, 'IK', NULL)`, [id.mert]);
    auth = await createTestAuth();
    app = await buildApp(createDb(appPool), { logger: false }, { userAuth: auth.userAuth, agentAuth: auth.agentAuth });
  });

  afterAll(async () => {
    await app?.close();
    await appPool?.end();
    await pool?.end();
  });

  it("pazarlamacı yalnızca kendi alanına, hakedişine, hesabına ve bildirimlerine girer; yetkisi etkisizdir", async () => {
    const ben = await call("P-MERT", "GET", "/manage/me");
    expect(ben.statusCode, ben.body).toBe(200);
    expect(ben.json()).toMatchObject({ calisma_turu: "PAZARLAMACI", genel_mudur: false, yetkiler: [] });
    for (const yol of ["/me/payouts", "/notifications", "/me/account", "/marketing/me/offerings"]) {
      expect((await call("P-MERT", "GET", yol)).statusCode, yol).toBe(200);
    }
    for (const yol of ["/tasks", "/recognitions/people", "/questions", "/me/week", "/manage/employees", "/payouts/runs"]) {
      const r = await call("P-MERT", "GET", yol);
      expect(r.statusCode, yol).toBe(403);
      expect(r.json().hata).toBe("Pazarlamacı hesabı yalnızca kendi satış alanına, hakedişine ve hesabına girer");
    }
    // Yönetim rotası alana açık ama PAZARLAMA yetkisi ister.
    const kat = await call("P-MERT", "GET", "/marketing/offerings");
    expect(kat.statusCode).toBe(403);
    expect(kat.json().hata).toBe("Pazarlamayı yalnızca PAZARLAMA yetkisi olan yönetir");
    expect((await call("P-AYSE", "GET", "/marketing/offerings")).statusCode).toBe(403);
    const alan = await call("P-AYSE", "GET", "/marketing/me/offerings");
    expect(alan.statusCode).toBe(403);
    expect(alan.json().hata).toBe("Bu alan pazarlamacılar içindir");
  });

  it("katalog: ad tektir, oran tahsilatın yüzdesidir; değişiklik denetim kaydına yazılır", async () => {
    const r = await call("P-PELIN", "POST", "/marketing/offerings", {
      ad: "Kurumsal web sitesi", aciklama: "5 sayfalık site, alan adı ve bir yıl bakım", komisyon_orani: 10, birim_id: birim.web,
    });
    expect(r.statusCode, r.body).toBe(201);
    web = r.json().id;
    expect(r.json()).toMatchObject({ ad: "Kurumsal web sitesi", komisyon_orani: 10, birim: { id: birim.web, ad: "Web Ekibi" }, aktif: true, pazarlamacilar: [] });
    const ayni = await call("P-PELIN", "POST", "/marketing/offerings", { ad: "kurumsal WEB sitesi", komisyon_orani: 5 });
    expect(ayni.statusCode).toBe(409);
    expect(ayni.json().hata).toBe("Katalogda bu adla bir iş var");
    expect((await call("P-PELIN", "POST", "/marketing/offerings", { ad: "Fazla", komisyon_orani: 150 })).statusCode).toBe(400);
    expect((await call("P-PELIN", "POST", "/marketing/offerings", { ad: "Birimsiz", komisyon_orani: 5, birim_id: randomUUID() })).statusCode).toBe(404);

    const p = await call("P-PELIN", "PATCH", `/marketing/offerings/${web}`, { komisyon_orani: 12.5 });
    expect(p.statusCode, p.body).toBe(200);
    expect(p.json().komisyon_orani).toBe(12.5);
    const { rows } = await pool.query(`SELECT ayrinti FROM audit_log WHERE islem = 'PAZARLAMA_IS' AND hedef = $1 ORDER BY id`, [`sales_offering:${web}`]);
    expect(rows.map((x) => x.ayrinti)).toEqual([
      expect.objectContaining({ yeni: expect.objectContaining({ komisyon_orani: 10 }) }),
      { yeni: { komisyon_orani: 12.5 }, onceki: { komisyon_orani: 10 } },
    ]);
  });

  it("eşleştirme: yalnızca pazarlamacıya, etkin işe; pazarlamacı eşlendiği etkin işleri görür ve bildirim alır", async () => {
    const liste = await call("P-PELIN", "GET", "/marketing/marketers");
    expect(liste.statusCode).toBe(200);
    expect(liste.json().pazarlamacilar.map((m: { crm_personel_id: string }) => m.crm_personel_id)).toEqual(["P-MERT"]);

    const seo = (await call("P-PELIN", "POST", "/marketing/offerings", { ad: "SEO danışmanlığı", komisyon_orani: 8 })).json().id as string;
    expect((await call("P-PELIN", "PUT", `/marketing/marketers/${id.john}/offerings`, { is_idleri: [web] })).statusCode).toBe(404);
    const e = await call("P-PELIN", "PUT", `/marketing/marketers/${id.mert}/offerings`, { is_idleri: [web, seo] });
    expect(e.statusCode, e.body).toBe(200);
    expect(e.json().isler.map((i: { ad: string }) => i.ad)).toEqual(["Kurumsal web sitesi", "SEO danışmanlığı"]);
    const bildirim = (await pool.query(`SELECT tur, baslik, govde FROM notifications WHERE alici_id = $1`, [id.mert])).rows;
    expect(bildirim).toEqual([expect.objectContaining({ tur: "PAZARLAMA", baslik: "Satabileceğin yeni işler" })]);
    expect(bildirim[0].govde).toContain("Kurumsal web sitesi (%12,5)");

    // Pasifleşen iş pazarlamacının listesinden düşer, yeniden eşlenemez; eşleşme kaldırılabilir.
    expect((await call("P-PELIN", "PATCH", `/marketing/offerings/${seo}`, { aktif: false })).statusCode).toBe(200);
    const benim = await call("P-MERT", "GET", "/marketing/me/offerings");
    expect(benim.json().isler).toEqual([
      expect.objectContaining({ id: web, ad: "Kurumsal web sitesi", komisyon_orani: 12.5, birim: "Web Ekibi", aciklama: "5 sayfalık site, alan adı ve bir yıl bakım" }),
    ]);
    expect((await call("P-PELIN", "PUT", `/marketing/marketers/${id.mert}/offerings`, { is_idleri: [web] })).json().isler).toHaveLength(1);
    const pasif = await call("P-PELIN", "PUT", `/marketing/marketers/${id.mert}/offerings`, { is_idleri: [web, seo] });
    expect(pasif.statusCode).toBe(409);
    expect(pasif.json().hata).toBe("Pasif bir iş pazarlamacıya eşlenmez");
    const k = (await call("P-PELIN", "GET", "/marketing/offerings")).json();
    const katalog = k.isler as { ad: string; aktif: boolean; pazarlamacilar: unknown[] }[];
    expect(katalog.map((i) => [i.ad, i.aktif, i.pazarlamacilar.length])).toEqual([["Kurumsal web sitesi", true, 1], ["SEO danışmanlığı", false, 0]]);
    // Birim seçenekleri yanıtta: PAZARLAMA yetkisi organizasyonu görmeyi kapsamaz.
    expect(k.birimler).toEqual([{ id: birim.sirket, ad: "Şirket" }, { id: birim.web, ad: "Web Ekibi" }]);
  });

  it("pazarlamacıya görev kartı ve kupa verilmez; açık kartı olan kişi pazarlamacıya çevrilmez", async () => {
    const kart = await call("P-PELIN", "POST", "/tasks", { id: randomUUID(), baslik: "Teklif hazırla", atanan_id: id.mert });
    expect(kart.statusCode).toBe(409);
    expect(kart.json().hata).toBe("Pazarlamacıya görev kartı atanmaz");
    const kupa = await call("P-AYSE", "POST", "/recognitions", { alan_id: id.mert, kupa: "SORUN_COZME", mesaj: "Harika bir müşteri getirdin, teşekkürler!" });
    expect(kupa.statusCode).toBe(400);
    expect(kupa.json().hata).toBe("Pazarlamacıya kupa verilmez");
    const kisiler = (await call("P-AYSE", "GET", "/recognitions/people")).json().kisiler as { employee_id: string }[];
    expect(kisiler.map((k) => k.employee_id)).not.toContain(id.mert);

    expect((await call("P-PELIN", "POST", "/tasks", { id: randomUUID(), baslik: "Ana sayfa", atanan_id: id.ayse })).statusCode).toBe(201);
    const ayse = await call("P-PELIN", "PATCH", `/manage/employees/${id.ayse}`, { calisma_turu: "PAZARLAMACI" });
    expect(ayse.statusCode).toBe(409);
    expect(ayse.json().hata).toBe("Pazarlamacıya görev kartı atanmaz: önce kişinin açık kartlarını kapat ya da başkasına ata");
    const mesaili = await call("P-PELIN", "PATCH", `/manage/employees/${id.john}`, { calisma_turu: "PAZARLAMACI", mesai_baslangic: "09:00", mesai_bitis: "17:00" });
    expect(mesaili.statusCode).toBe(400);
    const john = await call("P-PELIN", "PATCH", `/manage/employees/${id.john}`, { calisma_turu: "PAZARLAMACI" });
    expect(john.statusCode, john.body).toBe(200);
    expect(john.json()).toMatchObject({ calisma_turu: "PAZARLAMACI", mesai_baslangic: null, mesai_bitis: null });
    expect((await call("P-JOHN", "GET", "/tasks")).statusCode).toBe(403);
    expect((await call("P-JOHN", "GET", "/marketing/me/offerings")).json().isler).toEqual([]);
  });
});
