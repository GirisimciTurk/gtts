/**
 * Dış sistemler: API istemcileri ve rapor çekme. TEST_DATABASE_URL tanımlı değilse atlanır; veritabanı sıfırlanır.
 *
 * Örgüt: Şirket (GM) → Yazılım (müdür) → Ekip A (Ayşe); Şirket → Satış → Ekip S (Selin).
 */
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ApiClient, ExtReportResponse } from "@gtts/api";
import { buildApp } from "../src/app.js";
import { CompanyPool, createDb } from "../src/db/client.js";
import { migrate } from "../src/db/migrate.js";
import { createTestAuth, type TestAuth } from "./helpers/auth.js";

const url = process.env.TEST_DATABASE_URL;
const SAAT = 3600;

describe.skipIf(!url)("dış sistemler", () => {
  let pool: pg.Pool;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let auth: TestAuth;
  const k = { gm: randomUUID(), yaz: randomUUID(), satis: randomUUID(), ayse: randomUUID(), selin: randomUUID() };
  const u = { sirket: randomUUID(), yazilim: randomUUID(), a: randomUUID(), satisD: randomUUID(), s: randomUUID() };

  const crm = async (kim: keyof typeof k, method: "GET" | "POST" | "DELETE", yol: string, payload?: object) =>
    app.inject({ method, url: `/api/v1${yol}`, payload, headers: { authorization: `Bearer ${await auth.userToken(kim)}` } });
  const ext = (anahtar: string | null, yol: string, dil?: string) =>
    app.inject({
      method: "GET",
      url: `/api/v1/ext/reports/${yol}`,
      headers: { ...(anahtar ? { authorization: `Bearer ${anahtar}` } : {}), ...(dil ? { "accept-language": dil } : {}) },
    });
  const tanimla = async (govde: object) => {
    const r = await crm("gm", "POST", "/api-clients", govde);
    expect(r.statusCode, r.body).toBe(201);
    return r.json<ApiClient & { api_anahtari: string; imza_anahtari: string }>();
  };

  async function gun(kim: string, tarih: string, netSaat: number, durum = "NORMAL") {
    const gelis = netSaat > 0 ? new Date(`${tarih}T06:00:00Z`) : null;
    await pool.query(
      `INSERT INTO daily_summaries (employee_id, is_gunu, gelis, cikis, tahmini_cikis, gun_durumu, net_calisma_sn, beklenen_sn,
         tatil_calismasi_sn, aciklanmamis_sn, gunluk_sinir_asildi)
       VALUES ($1, $2, $3, $4, false, $5, $6, $7, 0, 600, false)`,
      [kim, tarih, gelis, gelis ? new Date(gelis.getTime() + netSaat * SAAT * 1000) : null, durum, netSaat * SAAT, 9 * SAAT],
    );
  }

  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: url });
    await admin.connect();
    await admin.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await admin.end();
    await migrate(url!, () => {});
    pool = new CompanyPool({ connectionString: url });
    await pool.query(`INSERT INTO offices (id, ad, kod) VALUES (1, 'İstanbul', 'IST')`);
    for (const [ad, id] of Object.entries(k)) {
      await pool.query(`INSERT INTO employees (id, crm_personel_id, ad_soyad, office_id, ulke, saat_dilimi) VALUES ($1, $2, $2, 1, 'TR', 'Europe/Istanbul')`, [id, ad]);
    }
    const birim = (id: string, ad: string, tur: string, ust: string | null, yonetici: string) =>
      pool.query(`INSERT INTO org_units (id, ad, tur, ust_birim_id, yonetici_id) VALUES ($1, $2, $3, $4, $5)`, [id, ad, tur, ust, yonetici]);
    await birim(u.sirket, "Şirket", "SIRKET", null, k.gm);
    await birim(u.yazilim, "Yazılım", "DEPARTMAN", u.sirket, k.yaz);
    await birim(u.a, "Ekip A", "EKIP", u.yazilim, k.yaz);
    await birim(u.satisD, "Satış", "DEPARTMAN", u.sirket, k.satis);
    await birim(u.s, "Ekip S", "EKIP", u.satisD, k.satis);
    await pool.query(`INSERT INTO unit_memberships (employee_id, unit_id, baslangic) VALUES ($1, $2, '2026-01-01'), ($3, $4, '2026-01-01')`, [k.ayse, u.a, k.selin, u.s]);

    // Ayşe: 2 tam gün (9 sa), yarım gün izin (4,5 sa), 1 gün izin, 1 gün raporlu. Selin: 1 gün 8 sa.
    await gun(k.ayse, "2026-10-05", 9);
    await gun(k.ayse, "2026-10-06", 9);
    await gun(k.ayse, "2026-10-07", 4.5, "YARIM_GUN_IZIN");
    await gun(k.ayse, "2026-10-08", 0, "IZIN");
    await gun(k.ayse, "2026-10-09", 0, "RAPORLU");
    await gun(k.selin, "2026-10-05", 8);
    // Ayşe'nin zaman aralıkları: 6 sa görevsiz çalışma, 1 sa toplantı.
    for (const [bas, saat, kat] of [["2026-10-05T06:00:00Z", 6, "GOREVSIZ"], ["2026-10-06T06:00:00Z", 1, "TOPLANTI"]] as const) {
      const b = new Date(bas);
      await pool.query(
        `INSERT INTO time_entries (employee_id, is_gunu, baslangic, bitis, kategori, unit_id) VALUES ($1, $2, $3, $4, $5, $6)`,
        [k.ayse, bas.slice(0, 10), b, new Date(b.getTime() + saat * SAAT * 1000), kat, u.a],
      );
    }

    auth = await createTestAuth();
    app = await buildApp(createDb(pool), { logger: false }, { userAuth: auth.userAuth });
  });

  afterAll(async () => {
    await app?.close();
    await pool?.end();
  });

  const EKIM = "from=2026-10-01&to=2026-10-31";
  let bordro: Awaited<ReturnType<typeof tanimla>>;

  it("istemcileri yalnızca genel müdür tanımlar; anahtar yalnızca bir kez gösterilir", async () => {
    expect((await crm("yaz", "GET", "/api-clients")).statusCode).toBe(403);
    expect((await crm("yaz", "POST", "/api-clients", { ad: "X", birimler: [u.a], rapor_turleri: ["mesai"] })).statusCode).toBe(403);

    bordro = await tanimla({ ad: "Bordro sistemi", birimler: [u.yazilim], rapor_turleri: ["mesai", "izin"] });
    expect(bordro.api_anahtari).toMatch(/^gtts_[A-Za-z0-9_-]{43}$/);
    expect(bordro.imza_anahtari.length).toBeGreaterThanOrEqual(43);
    expect(bordro).toMatchObject({ kisi_bazinda: false, aktif: true, birimler: [{ id: u.yazilim, ad: "Yazılım" }], anahtar_onek: bordro.api_anahtari.slice(0, 12) });

    // Ad büyük/küçük harf ayrılmadan tekildir.
    expect((await crm("gm", "POST", "/api-clients", { ad: "BORDRO SISTEMI", birimler: [u.a], rapor_turleri: ["mesai"] })).statusCode).toBe(409);
    expect((await crm("gm", "POST", "/api-clients", { ad: "Y", birimler: [randomUUID()], rapor_turleri: ["mesai"] })).statusCode).toBe(404);
    expect((await crm("gm", "POST", "/api-clients", { ad: "Y", birimler: [u.a], rapor_turleri: ["bordro"] })).statusCode).toBe(400);

    const liste = await crm("gm", "GET", "/api-clients");
    expect(liste.statusCode).toBe(200);
    expect(liste.body).not.toContain(bordro.api_anahtari);
    expect(liste.body).not.toContain(bordro.imza_anahtari);
    const { rows } = await pool.query(`SELECT anahtar_ozeti FROM api_clients WHERE id = $1`, [bordro.id]);
    expect(rows[0].anahtar_ozeti).not.toBe(bordro.api_anahtari);
    const denetim = await pool.query(`SELECT islem FROM audit_log WHERE hedef = $1`, [bordro.id]);
    expect(denetim.rows.map((r) => r.islem)).toEqual(["API_ISTEMCISI_TANIMI"]);
  });

  it("rapor çekme: anahtar, rapor türü ve birim sınırı", async () => {
    expect((await ext(null, `mesai?${EKIM}`)).statusCode).toBe(401);
    expect((await ext("gtts_yanlis", `mesai?${EKIM}`)).statusCode).toBe(401);
    expect((await ext(bordro.api_anahtari, `zaman?${EKIM}`)).statusCode).toBe(403);
    expect((await ext(bordro.api_anahtari, `mesai?${EKIM}&birim=${u.s}`)).statusCode).toBe(403);
    expect((await ext(bordro.api_anahtari, "mesai?from=2026-10-31&to=2026-10-01")).statusCode).toBe(400);

    const m = await ext(bordro.api_anahtari, `mesai?${EKIM}`);
    expect(m.statusCode, m.body).toBe(200);
    const mesai = m.json<ExtReportResponse>();
    expect(mesai.tur).toBe("mesai");
    if (mesai.tur !== "mesai") return;
    // Yalnızca Yazılım'ın alt birimleri; kişi bazında veri yok; açıklanmamış süre yok.
    expect(mesai.kisi_bazinda).toBe(false);
    expect(mesai.veri.kisiler).toEqual([]);
    expect(mesai.veri.birimler.map((b) => b.ad)).toEqual(["Ekip A"]);
    expect(mesai.veri.toplam).toEqual({ kisi_sayisi: 1, calisilan_gun: 3, net_calisma_sn: 22.5 * SAAT, beklenen_sn: 45 * SAAT, tatil_calismasi_sn: 0 });
    expect(m.body).not.toContain("aciklanmamis");

    const i = (await ext(bordro.api_anahtari, `izin?${EKIM}`)).json<ExtReportResponse>();
    if (i.tur !== "izin") throw new Error(i.tur);
    // İzin, raporlu ve yarım gün ayrılmadan: 1 + 1 + 0,5.
    expect(i.veri.toplam).toEqual({ kisi_sayisi: 1, izinli_kisi: 1, izinli_gun: 2.5 });
    expect(JSON.stringify(i)).not.toContain("RAPORLU");

    const son = await pool.query(`SELECT son_kullanim FROM api_clients WHERE id = $1`, [bordro.id]);
    expect(son.rows[0].son_kullanim).not.toBeNull();
    const denetim = await pool.query(`SELECT hedef FROM audit_log WHERE yapan = $1 AND islem = 'DIS_RAPOR' ORDER BY id`, [bordro.id]);
    expect(denetim.rows.map((r) => r.hedef)).toEqual(["mesai 2026-10-01/2026-10-31", "izin 2026-10-01/2026-10-31"]);
  });

  it("izin raporu iş günüyle sayar: arifedeki izin ya da rapor yarım gün, tatildeki rapor sayılmaz (tür anlaşılmasın)", async () => {
    const tatil = (tarih: string, kapsam: string) =>
      pool.query(`INSERT INTO holidays (id, tarih, ad, ulke, kapsam, tur) VALUES ($1, $2, 'Test tatili', 'TR', $3, 'RESMI')`, [randomUUID(), tarih, kapsam]);
    const izinli = async () => {
      const i = (await ext(bordro.api_anahtari, `izin?${EKIM}`)).json<ExtReportResponse>();
      if (i.tur !== "izin") throw new Error(i.tur);
      return i.veri.toplam.izinli_gun;
    };
    try {
      await tatil("2026-10-08", "OGLEDEN_SONRA");
      expect(await izinli()).toBe(2); // 0,5 (yarım gün) + 0,5 (arifede izin) + 1 (rapor)
      await tatil("2026-10-09", "OGLEDEN_SONRA");
      expect(await izinli()).toBe(1.5);
      // Rapor resmi tatile denk gelince gün RAPORLU kalır; olağan izin orada TATIL olurdu: sayılmaz.
      await pool.query(`UPDATE holidays SET kapsam = 'TAM' WHERE tarih = '2026-10-09'`);
      expect(await izinli()).toBe(1);
    } finally {
      await pool.query(`DELETE FROM holidays WHERE ad = 'Test tatili'`);
    }
  });

  it("kişi bazında veri yalnızca izin verilmişse", async () => {
    const toplu = await tanimla({ ad: "Pano", birimler: [u.sirket], rapor_turleri: ["toplanti", "zaman", "mesai"] });
    const kisili = await tanimla({ ad: "Analiz", birimler: [u.sirket], rapor_turleri: ["toplanti", "mesai"], kisi_bazinda: true });

    const t1 = (await ext(toplu.api_anahtari, `toplanti?${EKIM}`)).json<ExtReportResponse>();
    if (t1.tur !== "toplanti") throw new Error(t1.tur);
    expect(t1.veri.kisiler).toEqual([]);
    expect(t1.veri.ekipler).toEqual([expect.objectContaining({ ad: "Ekip A", toplanti_sn: SAAT, calisma_sn: 7 * SAAT })]);

    const t2 = (await ext(kisili.api_anahtari, `toplanti?${EKIM}`)).json<ExtReportResponse>();
    if (t2.tur !== "toplanti") throw new Error(t2.tur);
    expect(t2.veri.kisiler.map((x) => x.crm_personel_id)).toEqual(["ayse"]);

    const m2 = (await ext(kisili.api_anahtari, `mesai?${EKIM}`)).json<ExtReportResponse>();
    if (m2.tur !== "mesai") throw new Error(m2.tur);
    expect(m2.veri.birimler.map((b) => b.ad)).toEqual(["Ekip A", "Ekip S"]);
    expect(m2.veri.kisiler.map((x) => [x.crm_personel_id, x.net_calisma_sn / SAAT])).toEqual([["ayse", 22.5], ["selin", 8]]);

    const z = (await ext(toplu.api_anahtari, `zaman?${EKIM}&boyut=departman`)).json<ExtReportResponse>();
    if (z.tur !== "zaman") throw new Error(z.tur);
    expect(z.veri.satirlar.map((s) => [s.ad, s.sure_sn / SAAT])).toEqual([["Yazılım", 7]]);
  });

  it("CSV istemcinin dil başlığıyla", async () => {
    const c = await ext(bordro.api_anahtari, `mesai?${EKIM}&format=csv`, "en-US,en;q=0.9");
    expect(c.statusCode).toBe(200);
    expect(c.headers["content-disposition"]).toContain("mesai-2026-10-01-2026-10-31.csv");
    const satirlar = c.body.replace(/^﻿/, "").trim().split("\r\n");
    expect(satirlar).toEqual(["Unit;People;Days worked;Net work (h);Expected (h);Holiday work (h)", "Ekip A;1;3;22.50;45.00;0.00"]);
  });

  it("iptal edilen istemcinin anahtarı hemen geçersiz olur", async () => {
    const r = await crm("gm", "DELETE", `/api-clients/${bordro.id}`);
    expect(r.statusCode).toBe(200);
    expect(r.json<ApiClient>()).toMatchObject({ aktif: false });
    expect((await ext(bordro.api_anahtari, `mesai?${EKIM}`)).statusCode).toBe(401);
    expect((await crm("gm", "DELETE", `/api-clients/${randomUUID()}`)).statusCode).toBe(404);
    // İptal edilenin adı yeniden kullanılabilir.
    expect((await crm("gm", "POST", "/api-clients", { ad: "Bordro sistemi", birimler: [u.a], rapor_turleri: ["mesai"] })).statusCode).toBe(201);
  });
});
