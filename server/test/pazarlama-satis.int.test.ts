/**
 * Dış pazarlamacı, 2. aşama (0057_pazarlama_satis.sql, kullanıcı kararı 9 Aralık 2026): müşteriyi ilk kaydeden 90 gün
 * korunur; satışı pazarlamacı bildirir, PAZARLAMA onaylar (oran kilitlenir, birime bağlanır, koruma uzar) ya da reddeder;
 * birim yöneticisi kartı satışa bağlar, pazarlamacı birimi ve işin durumunu görür.
 * TEST_DATABASE_URL tanımlı değilse atlanır; veritabanı sıfırlanır.
 */
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { CompanyPool, createDb } from "../src/db/client.js";
import { migrate } from "../src/db/migrate.js";
import { alanAdi, musteriAnahtari, vergiNumarasi } from "../src/routes/marketing-sales.js";
import { appRolePool } from "./helpers/app-role.js";
import { createTestAuth, type TestAuth } from "./helpers/auth.js";

const url = process.env.TEST_DATABASE_URL;

describe("müşteri anahtarları", () => {
  it("ünvan: Türkçe harfler katlanır, noktalama ve şirket ekleri atılır", () => {
    expect(musteriAnahtari("ABC Yazılım Ltd. Şti.")).toBe("abc yazilim");
    expect(musteriAnahtari("abc YAZILIM A.Ş.")).toBe("abc yazilim");
    expect(musteriAnahtari("Şahin & Oğulları San. ve Tic. A.Ş.")).toBe("sahin ogullari");
    expect(musteriAnahtari("İstanbul Gıda GmbH")).toBe("istanbul gida");
    expect(musteriAnahtari("Ltd")).toBe("ltd");
    expect(musteriAnahtari("..")).toBeNull();
  });
  it("vergi numarası ve alan adı", () => {
    expect(vergiNumarasi("123 456-7890")).toBe("1234567890");
    expect(vergiNumarasi("de 123456789")).toBe("DE123456789");
    expect(vergiNumarasi("12")).toBeNull();
    expect(alanAdi("https://www.ABCyazilim.com.tr/iletisim?x=1")).toBe("abcyazilim.com.tr");
    expect(alanAdi("satis@abcyazilim.com.tr")).toBe("abcyazilim.com.tr");
    expect(alanAdi("abcyazilim.com.tr:8080")).toBe("abcyazilim.com.tr");
    expect(alanAdi("abc")).toBeNull();
  });
});

describe.skipIf(!url)("Dış pazarlamacı: müşteri koruması, satış onayı ve iç ekibe bağlama", () => {
  let pool: pg.Pool;
  let appPool: pg.Pool;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let auth: TestAuth;
  const id = { pelin: randomUUID(), ayse: randomUUID(), deniz: randomUUID(), mert: randomUUID(), sena: randomUUID() };
  const birim = { sirket: randomUUID(), web: randomUUID() };
  let web = "";
  let seo = "";
  let abc = "";
  let satis = "";

  const call = async (kim: string, method: "GET" | "POST" | "PATCH" | "PUT", path: string, payload?: unknown) =>
    app.inject({
      method,
      url: `/api/v1${path}`,
      headers: { authorization: `Bearer ${await auth.userToken(kim)}` },
      ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
    });
  const bildirimler = async (kim: string) =>
    (await pool.query(`SELECT baslik, govde, baglanti FROM notifications WHERE alici_id = $1 AND tur = 'PAZARLAMA' ORDER BY sira`, [kim])).rows;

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
         ($3, 'P-DENIZ', 'Deniz Kod', 'deniz@firma.test', 'Ankara', 'Europe/Istanbul', 'TAM_ZAMANLI', '09:00', '18:00', true, '2020-01-06'),
         ($4, 'P-MERT', 'Mert Satış', 'mert@disari.test', 'İzmir', 'Europe/Istanbul', 'PAZARLAMACI', NULL, NULL, true, '2026-01-05'),
         ($5, 'P-SENA', 'Sena Satış', 'sena@disari.test', 'Bursa', 'Europe/Istanbul', 'PAZARLAMACI', NULL, NULL, true, '2026-01-05')`,
      [id.pelin, id.ayse, id.deniz, id.mert, id.sena],
    );
    await pool.query(
      `INSERT INTO org_units (id, crm_birim_id, ad, tur, ust_birim_id, yonetici_id) VALUES
         ($1, 'B-SIRKET', 'Şirket', 'SIRKET', NULL, $3), ($2, 'B-WEB', 'Web Ekibi', 'EKIP', $1, $4)`,
      [birim.sirket, birim.web, id.pelin, id.ayse],
    );
    for (const k of ["ayse", "deniz", "mert", "sena"] as const) {
      await pool.query(`INSERT INTO unit_memberships (employee_id, unit_id, baslangic) VALUES ($1, $2, '2020-01-06')`, [id[k], birim.web]);
    }
    auth = await createTestAuth();
    app = await buildApp(createDb(appPool), { logger: false }, { userAuth: auth.userAuth, agentAuth: auth.agentAuth });
    web = (await call("P-PELIN", "POST", "/marketing/offerings", { ad: "Kurumsal web sitesi", komisyon_orani: 10, birim_id: birim.web })).json().id;
    seo = (await call("P-PELIN", "POST", "/marketing/offerings", { ad: "SEO danışmanlığı", komisyon_orani: 8 })).json().id;
    for (const k of ["mert", "sena"] as const) {
      expect((await call("P-PELIN", "PUT", `/marketing/marketers/${id[k]}/offerings`, { is_idleri: [web] })).statusCode).toBe(200);
    }
    await pool.query(`DELETE FROM notifications`);
  });

  afterAll(async () => {
    await app?.close();
    await appPool?.end();
    await pool?.end();
  });

  it("müşteriyi ilk kaydeden 90 gün korunur; aynı müşteri ad, vergi no ya da alan adıyla tanınır", async () => {
    const r = await call("P-MERT", "POST", "/marketing/me/customers", {
      unvan: "ABC Yazılım Ltd. Şti.", vergi_no: "123 456 7890", alan_adi: "https://www.abcyazilim.com.tr/iletisim", yetkili: "Can Bey", iletisim: "0212 000 00 00",
    });
    expect(r.statusCode, r.body).toBe(201);
    abc = r.json().id;
    expect(r.json()).toMatchObject({ unvan: "ABC Yazılım Ltd. Şti.", vergi_no: "1234567890", alan_adi: "abcyazilim.com.tr", korunuyor: true, satis_sayisi: 0 });
    const gun = (Date.parse(r.json().koruma_bitis) - Date.now()) / 86_400_000;
    expect(gun).toBeGreaterThan(89.9);
    expect(gun).toBeLessThan(90.1);

    const tekrar = await call("P-MERT", "POST", "/marketing/me/customers", { unvan: "abc yazılım" });
    expect(tekrar.statusCode).toBe(409);
    expect(tekrar.json().hata).toBe("Bu müşteriyi zaten kaydettin");
    for (const govde of [{ unvan: "ABC YAZILIM A.Ş." }, { unvan: "Başka Ad", vergi_no: "1234567890" }, { unvan: "Başka Ad", alan_adi: "info@abcyazilim.com.tr" }]) {
      const k = await call("P-SENA", "POST", "/marketing/me/customers", govde);
      expect(k.statusCode, JSON.stringify(govde)).toBe(409);
      expect(k.json().hata).toBe("Bu müşteri başka bir pazarlamacının 90 günlük korumasında");
    }
    expect((await call("P-SENA", "POST", "/marketing/me/customers", { unvan: "Sena Müşteri", vergi_no: "12" })).json().hata).toBe("Vergi numarası 5–20 harf ve rakamdan oluşmalı");
    expect((await call("P-SENA", "POST", "/marketing/me/customers", { unvan: "Sena Müşteri", alan_adi: "abc" })).statusCode).toBe(400);
    expect((await call("P-SENA", "POST", "/marketing/me/customers", { unvan: "..." })).json().hata).toBe("Ünvan harf ya da rakam içermeli");

    expect((await call("P-MERT", "PATCH", `/marketing/me/customers/${abc}`, { iletisim: "can@abcyazilim.com.tr" })).json().iletisim).toBe("can@abcyazilim.com.tr");
    expect((await call("P-SENA", "PATCH", `/marketing/me/customers/${abc}`, { notlar: "benim" })).statusCode).toBe(404);
    expect((await call("P-SENA", "GET", "/marketing/me/customers")).json().musteriler).toEqual([]);
    expect((await call("P-AYSE", "POST", "/marketing/me/customers", { unvan: "İç Kişi" })).statusCode).toBe(403);
  });

  it("satış: eşlendiği etkin iş için bildirilir, PAZARLAMA'ya bildirim gider; onayda oran kilitlenir, birime bağlanır, koruma uzar", async () => {
    const eslesmemis = await call("P-MERT", "POST", "/marketing/me/sales", { musteri_id: abc, is_id: seo, tutar: 1000, para_birimi: "USD" });
    expect(eslesmemis.statusCode).toBe(409);
    expect(eslesmemis.json().hata).toBe("Bu işi satmak için eşlenmemişsin");
    expect((await call("P-SENA", "POST", "/marketing/me/sales", { musteri_id: abc, is_id: web, tutar: 1000, para_birimi: "USD" })).statusCode).toBe(404);

    const r = await call("P-MERT", "POST", "/marketing/me/sales", { musteri_id: abc, is_id: web, tutar: 120000, para_birimi: "TRY", aciklama: "5 sayfa + bakım" });
    expect(r.statusCode, r.body).toBe(201);
    satis = r.json().id;
    expect(r.json()).toMatchObject({ durum: "BEKLIYOR", komisyon_orani: 10, birim: null, is_durumu: null, tutar: 120000, para_birimi: "TRY" });
    expect(await bildirimler(id.pelin)).toEqual([
      expect.objectContaining({ baslik: "Yeni satış bildirimi", govde: "Mert Satış: ABC Yazılım Ltd. Şti. — Kurumsal web sitesi, 120.000 TRY. Onayını bekliyor." }),
    ]);

    // Beklerken oran değişirse onay günceli kilitler; sonraki değişiklik onaylı satışı etkilemez.
    await call("P-PELIN", "PATCH", `/marketing/offerings/${web}`, { komisyon_orani: 12 });
    await pool.query(`UPDATE marketing_customers SET koruma_bitis = now() + interval '1 day' WHERE id = $1`, [abc]);
    expect((await call("P-AYSE", "POST", `/marketing/sales/${satis}/approve`, {})).statusCode).toBe(403);
    const onay = await call("P-PELIN", "POST", `/marketing/sales/${satis}/approve`, {});
    expect(onay.statusCode, onay.body).toBe(200);
    expect(onay.json()).toMatchObject({ durum: "ONAYLANDI", komisyon_orani: 12, birim: { id: birim.web, ad: "Web Ekibi" }, karar: { veren: { employee_id: id.pelin } } });
    await call("P-PELIN", "PATCH", `/marketing/offerings/${web}`, { komisyon_orani: 15 });
    const benim = (await call("P-MERT", "GET", "/marketing/me/sales")).json().satislar;
    expect(benim).toEqual([expect.objectContaining({ id: satis, durum: "ONAYLANDI", komisyon_orani: 12, birim: "Web Ekibi" })]);
    expect(benim[0]).not.toHaveProperty("karar");
    const musteri = (await call("P-MERT", "GET", "/marketing/me/customers")).json().musteriler[0];
    expect((Date.parse(musteri.koruma_bitis) - Date.now()) / 86_400_000).toBeGreaterThan(89.9);
    expect(musteri.satis_sayisi).toBe(1);
    expect((await call("P-PELIN", "POST", `/marketing/sales/${satis}/approve`, {})).json().hata).toBe("Satış zaten sonuçlandı");

    expect((await bildirimler(id.mert)).map((b) => b.baslik)).toContain("Satışın onaylandı");
    expect(await bildirimler(id.ayse)).toEqual([expect.objectContaining({ baslik: "Ekibine yeni satış bağlandı", baglanti: { ekran: "gorevler", satis } })]);
  });

  it("birim yöneticisi birimine bağlanan satışı görür ve kartı satışa bağlar; pazarlamacı işin durumunu görür", async () => {
    const liste = await call("P-AYSE", "GET", "/marketing/sales?gorevsiz=true");
    expect(liste.statusCode, liste.body).toBe(200);
    expect(liste.json().satislar.map((s: { id: string }) => s.id)).toEqual([satis]);
    expect(liste.json().satislar[0].musteri).toMatchObject({ unvan: "ABC Yazılım Ltd. Şti.", yetkili: "Can Bey", iletisim: "can@abcyazilim.com.tr" });
    expect((await call("P-DENIZ", "GET", "/marketing/sales")).statusCode).toBe(403);
    expect((await call("P-MERT", "GET", "/marketing/sales")).statusCode).toBe(403);

    const yetkisiz = await call("P-DENIZ", "POST", "/tasks", { id: randomUUID(), baslik: "ABC sitesi", satis_id: satis });
    expect(yetkisiz.statusCode).toBe(403);
    expect(yetkisiz.json().hata).toBe("Bu satışa görev kartı bağlama yetkin yok");
    const kart = randomUUID();
    const k = await call("P-AYSE", "POST", "/tasks", { id: kart, baslik: "ABC kurumsal site", atanan_id: id.deniz, satis_id: satis });
    expect(k.statusCode, k.body).toBe(201);
    const ikinci = await call("P-AYSE", "POST", "/tasks", { id: randomUUID(), baslik: "Yine ABC", atanan_id: id.deniz, satis_id: satis });
    expect(ikinci.statusCode).toBe(409);
    expect(ikinci.json().hata).toBe("Satışa zaten bir görev kartı bağlı");
    expect((await call("P-AYSE", "GET", "/marketing/sales?gorevsiz=true")).json().satislar).toEqual([]);
    expect((await call("P-AYSE", "GET", "/marketing/sales")).json().satislar[0].gorev).toMatchObject({ id: kart, baslik: "ABC kurumsal site", durum: "ACIK", atanan: { employee_id: id.deniz } });

    expect((await call("P-MERT", "GET", "/marketing/me/sales")).json().satislar[0].is_durumu).toBe("ACIK");
    expect((await bildirimler(id.mert)).map((b) => b.baslik)).toContain("Satışın için iş başladı");
    expect((await call("P-DENIZ", "PATCH", `/tasks/${kart}`, { durum: "TAMAMLANDI" })).statusCode).toBe(200);
    expect((await call("P-MERT", "GET", "/marketing/me/sales")).json().satislar[0].is_durumu).toBe("TAMAMLANDI");
  });

  it("ret gerekçe ister, geri çekme yalnızca beklerken, iptal yalnızca onaylıda; koruması başkasına geçen müşteriye satış bildirilmez", async () => {
    const yeni = async () => (await call("P-MERT", "POST", "/marketing/me/sales", { musteri_id: abc, is_id: web, tutar: 500, para_birimi: "USD" })).json().id as string;
    const red = await yeni();
    expect((await call("P-PELIN", "POST", `/marketing/sales/${red}/reject`, { not: "" })).statusCode).toBe(400);
    const r = await call("P-PELIN", "POST", `/marketing/sales/${red}/reject`, { not: "Fiyat uyuşmadı" });
    expect(r.json()).toMatchObject({ durum: "REDDEDILDI", karar: { not: "Fiyat uyuşmadı" } });
    expect((await call("P-MERT", "POST", `/marketing/me/sales/${red}/withdraw`)).json().hata).toBe("Satış zaten sonuçlandı");
    expect((await bildirimler(id.mert)).at(-1)).toMatchObject({ baslik: "Satışın reddedildi", govde: "ABC Yazılım Ltd. Şti. — Kurumsal web sitesi. Gerekçe: Fiyat uyuşmadı" });

    const geri = await yeni();
    expect((await call("P-SENA", "POST", `/marketing/me/sales/${geri}/withdraw`)).statusCode).toBe(404);
    expect((await call("P-MERT", "POST", `/marketing/me/sales/${geri}/withdraw`)).json().durum).toBe("IPTAL");

    const iptal = await call("P-PELIN", "POST", `/marketing/sales/${satis}/cancel`, { not: "Müşteri vazgeçti" });
    expect(iptal.json()).toMatchObject({ durum: "IPTAL", karar: { not: "Müşteri vazgeçti" } });
    expect((await call("P-PELIN", "POST", `/marketing/sales/${satis}/cancel`, { not: "Yine" })).json().hata).toBe("Yalnızca onaylanmış satış iptal edilir");

    // Mert'in koruması biter, Sena aynı müşteriyi kaydeder: Mert artık satış bildiremez.
    await pool.query(`UPDATE marketing_customers SET koruma_bitis = now() - interval '1 day' WHERE id = $1`, [abc]);
    const sena = await call("P-SENA", "POST", "/marketing/me/customers", { unvan: "ABC Yazılım A.Ş." });
    expect(sena.statusCode, sena.body).toBe(201);
    const gecti = await call("P-MERT", "POST", "/marketing/me/sales", { musteri_id: abc, is_id: web, tutar: 500, para_birimi: "USD" });
    expect(gecti.statusCode).toBe(409);
    expect(gecti.json().hata).toBe("Bu müşterinin koruması sona erdi ve başka bir pazarlamacıya geçti");

    const hepsi = (await call("P-PELIN", "GET", "/marketing/customers")).json().musteriler as { unvan: string; korunuyor: boolean; pazarlamaci: { employee_id: string } }[];
    expect(hepsi.map((m) => [m.unvan, m.korunuyor, m.pazarlamaci.employee_id])).toEqual([
      ["ABC Yazılım A.Ş.", true, id.sena],
      ["ABC Yazılım Ltd. Şti.", false, id.mert],
    ]);
  });
});
