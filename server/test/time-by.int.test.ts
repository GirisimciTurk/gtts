/**
 * CRM raporları: birimlere harcanan zaman. TEST_DATABASE_URL tanımlı değilse atlanır; veritabanı sıfırlanır.
 *
 * Örgüt: Şirket (GM) → Yazılım (müdür) → Ekip A (lider A), Ekip B (lider B); Şirket → Satış (müdür S)
 * → Ekip S. Ayşe Ekip A'da, Burak Ekip B'de, Selin Ekip S'de; Cem 15 Ekim'e kadar Ekip A'da, sonra B'de.
 */
import { randomUUID } from "node:crypto";
import { inflateRawSync } from "node:zlib";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { CustomerTimeResponse, MeetingLoadResponse, TimeByResponse } from "@gtts/api";
import { buildApp } from "../src/app.js";
import { CompanyPool, createDb } from "../src/db/client.js";
import { migrate } from "../src/db/migrate.js";
import { periods } from "../src/reports/time-by.js";
import { createTestAuth, type TestAuth } from "./helpers/auth.js";

const url = process.env.TEST_DATABASE_URL;
const SAAT = 3600;

describe("dönemler", () => {
  it("hafta Pazartesi'den, ay ayın 1'inden başlar", () => {
    expect(periods("2026-10-07", "2026-10-20", "hafta")).toEqual(["2026-10-05", "2026-10-12", "2026-10-19"]);
    expect(periods("2026-10-05", "2026-10-11", "hafta")).toEqual(["2026-10-05"]);
    expect(periods("2026-11-15", "2027-02-01", "ay")).toEqual(["2026-11-01", "2026-12-01", "2027-01-01", "2027-02-01"]);
  });
});

describe.skipIf(!url)("GET /crm-reports/time-by", () => {
  let pool: pg.Pool;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let auth: TestAuth;
  const k = { gm: randomUUID(), yaz: randomUUID(), liderA: randomUUID(), liderB: randomUUID(), satis: randomUUID(),
    ayse: randomUUID(), burak: randomUUID(), selin: randomUUID(), cem: randomUUID() };
  const u = { sirket: randomUUID(), yazilim: randomUUID(), a: randomUUID(), b: randomUUID(), satisD: randomUUID(), s: randomUUID() };
  const p = { portal: randomUUID(), mobil: randomUUID() };
  const g = { portal: randomUUID(), mobil: randomUUID(), teklif: randomUUID(), bos: randomUUID() };
  const toplanti = randomUUID();

  const get = async (kim: keyof typeof k, query: string) =>
    app.inject({ method: "GET", url: `/api/v1/crm-reports/time-by?${query}`, headers: { authorization: `Bearer ${await auth.userToken(kim)}` } });
  const json = async (kim: keyof typeof k, query: string) => {
    const r = await get(kim, query);
    expect(r.statusCode, r.body).toBe(200);
    return r.json<TimeByResponse>();
  };
  const saat = (r: TimeByResponse, anahtar: string | null) => (r.satirlar.find((s) => s.anahtar === anahtar)?.sure_sn ?? 0) / SAAT;

  /** Bir zaman aralığı: yerel 09:00'dan (UTC 06:00) başlayarak `saat` saat; birim o tarihteki üyelikten. */
  let sira = 0;
  async function aralik(kim: string, tarih: string, saatSayisi: number, kategori: string, ek: { task?: string; ce?: string } = {}) {
    // Aynı gündeki aralıklar çakışmasın: her biri bir öncekinin bittiği yerden başlar.
    const bas = new Date(Date.parse(`${tarih}T00:00:00Z`) + (sira++ % 20) * SAAT * 1000);
    const bit = new Date(bas.getTime() + saatSayisi * SAAT * 1000);
    sira += Math.ceil(saatSayisi) - 1;
    await pool.query(
      `INSERT INTO time_entries (employee_id, is_gunu, baslangic, bitis, kategori, task_id, calendar_event_id, unit_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7,
               (SELECT unit_id FROM unit_memberships WHERE employee_id = $1 AND baslangic <= $2::date AND (bitis IS NULL OR bitis > $2::date)))`,
      [kim, tarih, bas, bit, kategori, ek.task ?? null, ek.ce ?? null],
    );
    return { bas, bit };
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
    await birim(u.a, "Ekip A", "EKIP", u.yazilim, k.liderA);
    await birim(u.b, "Ekip B", "EKIP", u.yazilim, k.liderB);
    await birim(u.satisD, "Satış", "DEPARTMAN", u.sirket, k.satis);
    await birim(u.s, "Ekip S", "EKIP", u.satisD, k.satis);
    const uye = (kim: string, birimId: string, bas: string, bit: string | null = null) =>
      pool.query(`INSERT INTO unit_memberships (employee_id, unit_id, baslangic, bitis) VALUES ($1, $2, $3, $4)`, [kim, birimId, bas, bit]);
    await uye(k.ayse, u.a, "2026-01-01");
    await uye(k.burak, u.b, "2026-01-01");
    await uye(k.selin, u.s, "2026-01-01");
    await uye(k.cem, u.a, "2026-01-01", "2026-10-15");
    await uye(k.cem, u.b, "2026-10-15");

    await pool.query(`INSERT INTO projects (id, ad, unit_id) VALUES ($1, 'Portal', $2), ($3, 'Mobil', $4)`, [p.portal, u.a, p.mobil, u.b]);
    const gorev = (id: string, kim: string, baslik: string, proje: string | null, musteri: string | null, tur: string | null) =>
      pool.query(`INSERT INTO tasks (id, atanan_id, olusturan_id, baslik, proje_id, crm_musteri_id, is_turu) VALUES ($1, $2, $2, $3, $4, $5, $6)`,
        [id, kim, baslik, proje, musteri, tur]);
    await gorev(g.portal, k.ayse, "Portal girişi", p.portal, "M-1", "GELISTIRME");
    await gorev(g.mobil, k.burak, "Mobil ödeme", p.mobil, "M-2", "GELISTIRME");
    await gorev(g.teklif, k.selin, "Teklif", null, "M-1", "SATIS");
    await gorev(g.bos, k.cem, "Genel", null, null, null);
    await pool.query(
      `INSERT INTO calendar_events (id, employee_id, harici_id, kaynak, baslangic, bitis, proje_id, crm_musteri_id)
       VALUES ($1, $2, 'x1', 'ajan', '2026-10-06T10:00:00Z', '2026-10-06T11:00:00Z', $3, 'M-2')`,
      [toplanti, k.ayse, p.portal],
    );

    // Ayşe (Ekip A): 5 Ekim haftası Portal'da 6 sa, M-2 toplantısı 1 sa, mola 1 sa; 12 Ekim haftası 2 sa açıklanmamış.
    await aralik(k.ayse, "2026-10-05", 6, "GOREV", { task: g.portal });
    await aralik(k.ayse, "2026-10-06", 1, "TOPLANTI", { ce: toplanti });
    await aralik(k.ayse, "2026-10-06", 1, "MOLA");
    await aralik(k.ayse, "2026-10-13", 2, "ACIKLANMAMIS");
    // Burak (Ekip B): Mobil'de 4 sa.
    await aralik(k.burak, "2026-10-07", 4, "GOREV", { task: g.mobil });
    // Selin (Satış): teklif 3 sa, onaylı saha gününde M-3 müşterisinde 2 sa (göreve dağıtılmamış).
    await aralik(k.selin, "2026-10-08", 3, "GOREV", { task: g.teklif });
    const saha = await aralik(k.selin, "2026-10-09", 2, "SAHA");
    await pool.query(
      `INSERT INTO field_days (id, employee_id, planlanan, crm_musteri_id, durum) VALUES ($1, $2, tstzrange($3, $4), 'M-3', 'ONAYLANDI')`,
      [randomUUID(), k.selin, saha.bas, saha.bit],
    );
    // Cem: 14 Ekim Ekip A'da 5 sa, 16 Ekim Ekip B'de 3 sa (geçmiş süre eski ekipte kalır).
    await aralik(k.cem, "2026-10-14", 5, "GOREV", { task: g.bos });
    await aralik(k.cem, "2026-10-16", 3, "GOREVSIZ");

    auth = await createTestAuth();
    app = await buildApp(createDb(pool), { logger: false }, { userAuth: auth.userAuth });
  });

  afterAll(async () => {
    await app?.close();
    await pool?.end();
  });

  const EKIM = "from=2026-10-01&to=2026-10-31";

  it("yalnızca yöneticiler; kendi birimleri dışı ve hatalı aralık reddedilir", async () => {
    expect((await get("ayse", `boyut=musteri&${EKIM}`)).statusCode).toBe(403);
    expect((await get("liderB", `boyut=musteri&${EKIM}&birim=${u.a}`)).statusCode).toBe(403);
    expect((await get("yaz", `boyut=musteri&${EKIM}&birim=${u.a}`)).statusCode).toBe(200);
    expect((await get("yaz", "boyut=musteri&from=2026-10-31&to=2026-10-01")).statusCode).toBe(400);
    expect((await get("yaz", "boyut=musteri&from=2025-10-01&to=2026-10-31")).statusCode).toBe(400);
    expect((await get("yaz", `boyut=kisi&${EKIM}`)).statusCode).toBe(400);
  });

  it("ekip lideri yalnızca kendi ekibini görür; mola sayılmaz; ekip değişikliği geçmişi kaydırmaz", async () => {
    const a = await json("liderA", `boyut=musteri&${EKIM}`);
    // Ayşe 6 (M-1) + 1 (M-2 toplantısı) + 2 (açıklanmamış) + Cem 5 (14 Ekim, belirtilmemiş); mola yok.
    expect(a.toplam_sn / SAAT).toBe(14);
    expect(a.kisi_sayisi).toBe(2);
    expect(saat(a, "M-1")).toBe(6);
    expect(saat(a, "M-2")).toBe(1);
    expect(saat(a, null)).toBe(7);
    expect(a.satirlar.at(-1)!.anahtar).toBeNull();

    const b = await json("liderB", `boyut=musteri&${EKIM}`);
    expect(b.toplam_sn / SAAT).toBe(7); // Burak 4 + Cem 3
  });

  it("departman kırılımı: müdür kendi departmanını, genel müdür şirketi görür", async () => {
    const y = await json("yaz", `boyut=departman&${EKIM}`);
    expect(y.satirlar).toHaveLength(1);
    expect(y.satirlar[0]).toMatchObject({ anahtar: u.yazilim, ad: "Yazılım", sure_sn: 21 * SAAT, kisi_sayisi: 3 });

    const gm = await json("gm", `boyut=departman&${EKIM}`);
    expect(gm.satirlar.map((s) => [s.ad, s.sure_sn / SAAT])).toEqual([["Yazılım", 21], ["Satış", 5]]);

    // Saha aralığının müşterisi saha gününden gelir; aynı müşteriye iki departmanın süresi şirket toplamında birleşir.
    const m = await json("gm", `boyut=musteri&${EKIM}`);
    expect(saat(m, "M-1")).toBe(9);
    expect(saat(m, "M-3")).toBe(2);
    expect(m.satirlar.find((s) => s.anahtar === "M-1")!.kisi_sayisi).toBe(2);
  });

  it("proje ve iş türü kırılımı; birim süzgeci", async () => {
    const pr = await json("yaz", `boyut=proje&${EKIM}`);
    expect(pr.satirlar.map((s) => [s.ad, s.sure_sn / SAAT])).toEqual([["Portal", 7], ["Mobil", 4], [null, 10]]);
    const it = await json("gm", `boyut=is_turu&${EKIM}`);
    expect(saat(it, "GELISTIRME")).toBe(10);
    expect(saat(it, "SATIS")).toBe(3);
    const sadeceB = await json("yaz", `boyut=proje&${EKIM}&birim=${u.b}`);
    expect(sadeceB.toplam_sn / SAAT).toBe(7);
  });

  it("eğilim: kısa aralıkta haftalık, uzun aralıkta aylık seri", async () => {
    const h = await json("liderA", `boyut=musteri&${EKIM}`);
    expect(h.donem).toBe("hafta");
    expect(h.donemler).toEqual(["2026-09-28", "2026-10-05", "2026-10-12", "2026-10-19", "2026-10-26"]);
    expect(h.satirlar.find((s) => s.anahtar === null)!.seri.map((x) => x / SAAT)).toEqual([0, 0, 7, 0, 0]);
    const ay = await json("liderA", "boyut=musteri&from=2026-08-01&to=2026-11-30");
    expect(ay.donem).toBe("ay");
    expect(ay.donemler).toEqual(["2026-08-01", "2026-09-01", "2026-10-01", "2026-11-01"]);
    expect(ay.satirlar.find((s) => s.anahtar === "M-1")!.seri.map((x) => x / SAAT)).toEqual([0, 0, 6, 0]);
  });

  it("CSV ve XLSX", async () => {
    const c = await get("yaz", `boyut=is_turu&${EKIM}&format=csv`);
    expect(c.statusCode).toBe(200);
    expect(c.headers["content-disposition"]).toContain("zaman-is_turu-2026-10-01-2026-10-31.csv");
    const satirlar = c.body.replace(/^﻿/, "").trim().split("\r\n");
    expect(satirlar[0]!.split(";").slice(0, 4)).toEqual(["İş türü", "Toplam (sa)", "Kişi", "Pay (%)"]);
    expect(satirlar[1]).toMatch(/^Geliştirme;10,00;2;47,6;/);
    expect(satirlar.at(-1)).toMatch(/^Belirtilmemiş;11,00;2;52,4;/);

    const x = await get("yaz", `boyut=proje&${EKIM}&format=xlsx`);
    expect(x.statusCode).toBe(200);
    const zip = x.rawPayload;
    // Sayfanın içinde proje adı yazılı (yerel dosya başlıklarını dolaşarak sheet1.xml'i aç).
    let o = 0;
    let sayfa = "";
    while (zip.readUInt32LE(o) === 0x04034b50) {
      const boy = zip.readUInt32LE(o + 18);
      const adBoy = zip.readUInt16LE(o + 26);
      const ad = zip.subarray(o + 30, o + 30 + adBoy).toString();
      const veri = zip.subarray(o + 30 + adBoy, o + 30 + adBoy + boy);
      if (ad === "xl/worksheets/sheet1.xml") sayfa = inflateRawSync(veri).toString();
      o += 30 + adBoy + boy;
    }
    expect(sayfa).toContain("Portal");
    expect(sayfa).toContain("Belirtilmemiş");
  });

  describe("müşteri kartı", () => {
    const kart = async (kim: keyof typeof k, musteri: string) => {
      const r = await app.inject({ method: "GET", url: `/api/v1/crm-reports/customers/${musteri}`, headers: { authorization: `Bearer ${await auth.userToken(kim)}` } });
      return r;
    };
    const bu = new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Istanbul" }).format(new Date()).slice(0, 7);

    it("bu ay ve toplam süre, en çok zaman alan görevler; kapsam yöneticinin birimleri", async () => {
      // Bu ay Ayşe Portal'da 1 saat daha.
      await aralik(k.ayse, `${bu}-01`, 1, "GOREV", { task: g.portal });
      expect((await kart("ayse", "M-1")).statusCode).toBe(403);

      const gm = (await kart("gm", "M-1")).json<CustomerTimeResponse>();
      expect(gm).toMatchObject({ musteri: "M-1", sirket_geneli: true, ay: bu, kisi_sayisi: 2, ilk_tarih: "2026-10-05", gorevsiz_sn: 0 });
      expect(gm.toplam_sn / SAAT).toBe(10);
      expect(gm.bu_ay_sn / SAAT).toBe(1);
      expect(gm.gorevler.map((t) => [t.baslik, t.sure_sn / SAAT, t.bu_ay_sn / SAAT, t.atanan.ad_soyad])).toEqual([
        ["Portal girişi", 7, 1, "ayse"],
        ["Teklif", 3, 0, "selin"],
      ]);

      const a = (await kart("liderA", "M-1")).json<CustomerTimeResponse>();
      expect(a.sirket_geneli).toBe(false);
      expect(a.toplam_sn / SAAT).toBe(7);
      expect(a.gorevler.map((t) => t.baslik)).toEqual(["Portal girişi"]);

      const m2 = (await kart("gm", "M-2")).json<CustomerTimeResponse>();
      expect(m2.toplam_sn / SAAT).toBe(5);
      expect(m2.gorevsiz_sn / SAAT).toBe(1); // müşteriyle etiketli toplantı
    });

    it("saha ziyaretleri yalnızca kapsamdaki çalışanlardan", async () => {
      const s = (await kart("satis", "M-3")).json<CustomerTimeResponse>();
      expect(s.toplam_sn / SAAT).toBe(2);
      expect(s.gorevsiz_sn / SAAT).toBe(2);
      expect(s.saha_ziyaretleri).toHaveLength(1);
      expect(s.saha_ziyaretleri[0]).toMatchObject({ employee_id: k.selin, ad_soyad: "selin", gerceklesti: false });

      const y = (await kart("yaz", "M-3")).json<CustomerTimeResponse>();
      expect(y).toMatchObject({ toplam_sn: 0, ilk_tarih: null, saha_ziyaretleri: [], gorevler: [] });
    });
  });

  describe("toplantı yükü", () => {
    const yuk = async (kim: keyof typeof k, query: string) =>
      app.inject({ method: "GET", url: `/api/v1/crm-reports/meeting-load?${query}`, headers: { authorization: `Bearer ${await auth.userToken(kim)}` } });

    it("kişi ve ekip başına toplantı saati, oran ve haftalık ortalama", async () => {
      expect((await yuk("ayse", EKIM)).statusCode).toBe(403);
      expect((await yuk("liderA", "from=2026-10-31&to=2026-10-01")).statusCode).toBe(400);

      const r = await yuk("liderA", EKIM);
      expect(r.statusCode, r.body).toBe(200);
      const a = r.json<MeetingLoadResponse>();
      expect(a.haftalar).toEqual(["2026-09-28", "2026-10-05", "2026-10-12", "2026-10-19", "2026-10-26"]);
      // Ayşe: 1 sa toplantı / 9 sa net çalışma (mola sayılmaz); toplantı 5 Ekim haftasında, 2 haftada çalıştı.
      expect(a.kisiler.map((x) => x.crm_personel_id)).toEqual(["ayse", "cem"]);
      expect(a.kisiler[0]).toMatchObject({ toplanti_sn: SAAT, calisma_sn: 9 * SAAT, oran: 0.111, haftalik: [0, SAAT, 0, 0, 0], haftalik_ortalama_sn: SAAT / 2 });
      expect(a.kisiler[0]!.birim).toEqual({ id: u.a, ad: "Ekip A" });
      // Cem'in Ekip B'deki günü lider A'nın kapsamında değil.
      expect(a.kisiler[1]).toMatchObject({ toplanti_sn: 0, calisma_sn: 5 * SAAT, birim: { id: u.a, ad: "Ekip A" } });
      expect(a.ekipler).toEqual([expect.objectContaining({ id: u.a, ad: "Ekip A", kisi_sayisi: 2, toplanti_sn: SAAT, calisma_sn: 14 * SAAT, oran: 0.071 })]);
      expect(a.toplam).toMatchObject({ kisi_sayisi: 2, toplanti_sn: SAAT, calisma_sn: 14 * SAAT });

      const y = (await yuk("yaz", EKIM)).json<MeetingLoadResponse>();
      expect(y.ekipler.map((e) => e.ad)).toEqual(["Ekip A", "Ekip B"]);
      // Kişinin birimi aralıktaki son çalışma gününün birimi.
      expect(y.kisiler.find((x) => x.crm_personel_id === "cem")!.birim?.ad).toBe("Ekip B");
    });

    it("CSV kişi ve ekip tablosu, XLSX", async () => {
      const c = await yuk("yaz", `${EKIM}&format=csv&gorunum=ekip`);
      expect(c.headers["content-disposition"]).toContain("toplanti-yuku-2026-10-01-2026-10-31-ekip.csv");
      const satirlar = c.body.replace(/^\uFEFF/, "").trim().split("\r\n");
      expect(satirlar[0]!.split(";").slice(0, 6)).toEqual(["Ekip", "Kişi", "Toplantı (sa)", "Net çalışma (sa)", "Toplantı oranı (%)", "Haftalık ortalama (sa)"]);
      expect(satirlar[1]).toMatch(/^Ekip A;2;1,00;14,00;7,1;/);
      const k1 = await yuk("yaz", `${EKIM}&format=csv`);
      expect(k1.body.split("\r\n")[1]).toMatch(/^ayse;ayse;Ekip A;1,00;9,00;11,1;0,50;0,00;1,00;0,00/);
      const x = await yuk("yaz", `${EKIM}&format=xlsx`);
      expect(x.statusCode).toBe(200);
      expect(x.rawPayload.subarray(0, 2).toString()).toBe("PK");
    });
  });
});
