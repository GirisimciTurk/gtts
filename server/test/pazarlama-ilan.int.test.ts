/**
 * Dış pazarlamacı, 4. aşama (0059_pazarlama_ilan.sql, kullanıcı kararı 9 Aralık 2026): satış ilanları. İşe bağlı ilanı
 * yalnızca o işe eşlenenler görür; tek pazarlamacı üstlenir, aday bilgileri yalnızca ona görünür ve aday onun müşterisi
 * olarak korunur; ilana bağlı satış onaylanınca ilan satılır, ilan primi ilk tahsilatla hakedişe girer.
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

describe.skipIf(!url)("Dış pazarlamacı: satış ilanları", () => {
  let pool: pg.Pool;
  let appPool: pg.Pool;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let auth: TestAuth;
  const id = { pelin: randomUUID(), mert: randomUUID(), sena: randomUUID(), can: randomUUID() };
  const birim = { sirket: randomUUID() };
  const bugun = new Date(Date.now() + 3 * 3_600_000).toISOString().slice(0, 10);
  let web = "";
  let seo = "";
  let ilan = "";
  let genel = "";

  const call = async (kim: string, method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE", path: string, payload?: unknown) =>
    app.inject({
      method,
      url: `/api/v1${path}`,
      headers: { authorization: `Bearer ${await auth.userToken(kim)}` },
      ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
    });
  const bildirim = async (kim: string) => (await pool.query(`SELECT baslik, govde FROM notifications WHERE alici_id = $1 ORDER BY sira`, [kim])).rows;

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
         ($2, 'P-MERT', 'Mert Satış', 'mert@disari.test', 'İzmir', 'Europe/Istanbul', 'PAZARLAMACI', NULL, NULL, true, '2026-01-05'),
         ($3, 'P-SENA', 'Sena Satış', 'sena@disari.test', 'Bursa', 'Europe/Istanbul', 'PAZARLAMACI', NULL, NULL, true, '2026-01-05'),
         ($4, 'P-CAN', 'Can Satış', 'can@disari.test', 'Ankara', 'Europe/Istanbul', 'PAZARLAMACI', NULL, NULL, true, '2026-01-05')`,
      [id.pelin, id.mert, id.sena, id.can],
    );
    await pool.query(`INSERT INTO org_units (id, crm_birim_id, ad, tur, ust_birim_id, yonetici_id) VALUES ($1, 'B-SIRKET', 'Şirket', 'SIRKET', NULL, $2)`, [
      birim.sirket,
      id.pelin,
    ]);
    auth = await createTestAuth();
    app = await buildApp(createDb(appPool), { logger: false }, { userAuth: auth.userAuth, agentAuth: auth.agentAuth });
    web = (await call("P-PELIN", "POST", "/marketing/offerings", { ad: "Kurumsal web sitesi", komisyon_orani: 10 })).json().id;
    seo = (await call("P-PELIN", "POST", "/marketing/offerings", { ad: "SEO danışmanlığı", komisyon_orani: 8 })).json().id;
    await call("P-PELIN", "PUT", `/marketing/marketers/${id.mert}/offerings`, { is_idleri: [web] });
    await call("P-PELIN", "PUT", `/marketing/marketers/${id.sena}/offerings`, { is_idleri: [web] });
    await call("P-PELIN", "PUT", `/marketing/marketers/${id.can}/offerings`, { is_idleri: [seo] });
    await pool.query(`DELETE FROM notifications`);
  });

  afterAll(async () => {
    await app?.close();
    await appPool?.end();
    await pool?.end();
  });

  it("işe bağlı ilanı yalnızca o işe eşlenenler görür ve bildirim alır; aday bilgileri üstlenene kadar gizlidir", async () => {
    expect((await call("P-MERT", "POST", "/marketing/listings", { baslik: "Deneme" })).statusCode).toBe(403);
    expect((await call("P-PELIN", "POST", "/marketing/listings", { baslik: "Geçmiş", son_tarih: "2020-01-01" })).json().hata).toBe("Son tarih geçmiş olamaz");
    const r = await call("P-PELIN", "POST", "/marketing/listings", {
      baslik: "İzmir'de otel web sitesi istiyor",
      is_id: web,
      aday: { unvan: "Ege Otel A.Ş.", yetkili: "Deniz Hanım", iletisim: "0232 000 00 00" },
      prim: { tutar: 2500, para_birimi: "TRY" },
    });
    expect(r.statusCode, r.body).toBe(201);
    ilan = r.json().id;
    expect(r.json()).toMatchObject({ durum: "ACIK", aday: { unvan: "Ege Otel A.Ş." }, prim: { tutar: 2500, para_birimi: "TRY" } });
    genel = (await call("P-PELIN", "POST", "/marketing/listings", { baslik: "Her türlü iş: fuar katılımcıları" })).json().id;

    expect((await bildirim(id.mert)).map((b) => b.govde)).toEqual(["İzmir'de otel web sitesi istiyor. İlan primi: 2.500 TRY. İlk üstlenen alır.", "Her türlü iş: fuar katılımcıları. İlk üstlenen alır."]);
    expect((await bildirim(id.can)).map((b) => b.baslik)).toEqual(["Yeni satış ilanı"]);
    const mert = (await call("P-MERT", "GET", "/marketing/me/listings")).json().ilanlar;
    expect(mert.find((l: { id: string }) => l.id === ilan)).toMatchObject({ aday_var: true, aday: null, benim: false, musteri_id: null });
    expect((await call("P-CAN", "GET", "/marketing/me/listings")).json().ilanlar.map((l: { id: string }) => l.id)).toEqual([genel]);
    expect((await call("P-CAN", "POST", `/marketing/me/listings/${ilan}/claim`)).statusCode).toBe(404);
  });

  it("ilk üstlenen alır; aday üstlenenin müşterisi olur ve korunur; vazgeçince ilan açılır, koruma biter", async () => {
    const r = await call("P-MERT", "POST", `/marketing/me/listings/${ilan}/claim`);
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json()).toMatchObject({ durum: "ALINDI", benim: true, aday: { unvan: "Ege Otel A.Ş.", yetkili: "Deniz Hanım" } });
    const musteri = r.json().musteri_id;
    expect((await call("P-MERT", "GET", "/marketing/me/customers")).json().musteriler).toEqual([
      expect.objectContaining({ id: musteri, unvan: "Ege Otel A.Ş.", korunuyor: true, notlar: "İlandan: İzmir'de otel web sitesi istiyor" }),
    ]);
    const ikinci = await call("P-SENA", "POST", `/marketing/me/listings/${ilan}/claim`);
    expect(ikinci.statusCode).toBe(409);
    expect(ikinci.json().hata).toBe("İlan başka bir pazarlamacıda ya da kapalı");
    expect((await call("P-SENA", "POST", "/marketing/me/customers", { unvan: "Ege Otel" })).json().hata).toBe("Bu müşteri başka bir pazarlamacının 90 günlük korumasında");
    const sena = (await call("P-SENA", "GET", "/marketing/me/listings")).json().ilanlar;
    expect(sena.map((l: { id: string }) => l.id)).not.toContain(ilan);
    expect((await bildirim(id.pelin)).map((b) => b.govde)).toContain("İzmir'de otel web sitesi istiyor — Mert Satış");

    const v = await call("P-MERT", "POST", `/marketing/me/listings/${ilan}/release`);
    expect(v.json()).toMatchObject({ durum: "ACIK", benim: false, aday: null });
    expect((await call("P-MERT", "GET", "/marketing/me/customers")).json().musteriler[0].korunuyor).toBe(false);
    // Sena üstlenir: Mert'in eski kaydının koruması bittiği için aday Sena'nın olur.
    const s = await call("P-SENA", "POST", `/marketing/me/listings/${ilan}/claim`);
    expect(s.statusCode, s.body).toBe(200);
  });

  it("ilana bağlı satış: iş ve müşteri ilanla aynı olmalı; onayda ilan satılır, prim ilk tahsilatla hakedişe girer", async () => {
    const musteri = (await call("P-SENA", "GET", "/marketing/me/customers")).json().musteriler[0].id;
    const baska = (await call("P-SENA", "POST", "/marketing/me/customers", { unvan: "Başka Firma" })).json().id;
    expect((await call("P-MERT", "POST", "/marketing/me/sales", { musteri_id: (await call("P-MERT", "GET", "/marketing/me/customers")).json().musteriler[0].id, is_id: web, tutar: 1000, para_birimi: "TRY", ilan_id: ilan })).json().hata).toBe("Bu ilan sende değil");
    expect((await call("P-SENA", "POST", "/marketing/me/sales", { musteri_id: baska, is_id: web, tutar: 1000, para_birimi: "TRY", ilan_id: ilan })).json().hata).toBe("İlan başka bir müşteri için");

    const satis = await call("P-SENA", "POST", "/marketing/me/sales", { musteri_id: musteri, is_id: web, tutar: 50000, para_birimi: "TRY", ilan_id: ilan });
    expect(satis.statusCode, satis.body).toBe(201);
    expect(satis.json().ilan).toEqual({ id: ilan, baslik: "İzmir'de otel web sitesi istiyor" });
    expect((await call("P-SENA", "POST", `/marketing/me/listings/${ilan}/release`)).json().hata).toBe("İlana bağlı onay bekleyen satış var");
    expect((await call("P-PELIN", "POST", `/marketing/sales/${satis.json().id}/approve`, {})).statusCode).toBe(200);
    const l = (await call("P-PELIN", "GET", "/marketing/listings")).json().ilanlar.find((x: { id: string }) => x.id === ilan);
    expect(l).toMatchObject({ durum: "SATILDI", alan: { employee_id: id.sena }, satis: { id: satis.json().id, durum: "ONAYLANDI" } });
    expect((await call("P-PELIN", "POST", `/marketing/listings/${ilan}/close`)).json().hata).toBe("Satılan ilan kapatılmaz");

    // Tahsilat yokken prim hakedişe girmez; ilk tahsilatın günüyle girer.
    expect((await call("P-SENA", "GET", "/me/payouts")).json().bekleyen.kalemler).toEqual([]);
    await call("P-PELIN", "POST", `/marketing/sales/${satis.json().id}/collections`, { tutar: 10000, tahsil_tarihi: bugun });
    await call("P-PELIN", "POST", `/marketing/sales/${satis.json().id}/collections`, { tutar: 10000, tahsil_tarihi: bugun });
    const kalemler = (await call("P-SENA", "GET", "/me/payouts")).json().bekleyen.kalemler as { kalem: string; tutar: number }[];
    expect(kalemler.filter((k) => k.kalem === "ILAN_PRIMI")).toEqual([
      expect.objectContaining({ kalem: "ILAN_PRIMI", kaynak_id: ilan, gun: bugun, aciklama: "İzmir'de otel web sitesi istiyor", miktar: 1, tutar: 2500, para_birimi: "TRY" }),
    ]);
    expect(kalemler.filter((k) => k.kalem === "KOMISYON").map((k) => k.tutar)).toEqual([1000, 1000]);
  });

  it("kapatılan ilan üstlenilemez; son tarihi geçen ilan listede görünmez", async () => {
    const k = await call("P-PELIN", "POST", `/marketing/listings/${genel}/close`);
    expect(k.json().durum).toBe("KAPANDI");
    expect((await call("P-PELIN", "POST", `/marketing/listings/${genel}/close`)).json().hata).toBe("İlan zaten kapalı");
    expect((await call("P-MERT", "POST", `/marketing/me/listings/${genel}/claim`)).json().hata).toBe("İlan başka bir pazarlamacıda ya da kapalı");
    const eski = (await call("P-PELIN", "POST", "/marketing/listings", { baslik: "Yarın biter", son_tarih: bugun })).json().id;
    await pool.query(`UPDATE marketing_listings SET son_tarih = current_date - 2 WHERE id = $1`, [eski]);
    expect((await call("P-MERT", "GET", "/marketing/me/listings")).json().ilanlar.map((l: { id: string }) => l.id)).not.toContain(eski);
    expect((await call("P-MERT", "POST", `/marketing/me/listings/${eski}/claim`)).json().hata).toBe("İlanın son tarihi geçti");
  });
});
