/**
 * Zamanlanmış rapor gönderimi. Dönem ve adres kuralları her zaman; abonelik uçları ve gönderim işi
 * TEST_DATABASE_URL tanımlıysa (veritabanı sıfırlanır).
 */
import { createHmac, randomUUID } from "node:crypto";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ReportDelivery, ReportSubscription } from "@gtts/api";
import { buildApp } from "../src/app.js";
import { CompanyPool, createDb, type Db } from "../src/db/client.js";
import { migrate } from "../src/db/migrate.js";
import {
  deliverReports, dueAt, httpSender, isPrivateAddress, nextPeriodEnd, periodEnd, periodStart, sign, targetProblem, type Resolver, type Sender,
} from "../src/jobs/report-delivery.js";
import { createTestAuth, type TestAuth } from "./helpers/auth.js";

const url = process.env.TEST_DATABASE_URL;
const SAAT = 3600;

describe("dönemler", () => {
  it("günlük, haftalık (Pazartesi–Pazar) ve aylık", () => {
    // 7 Ekim 2026 Çarşamba.
    expect(periodEnd("GUNLUK", "2026-10-07")).toBe("2026-10-07");
    expect(periodEnd("HAFTALIK", "2026-10-07")).toBe("2026-10-11");
    expect(periodEnd("HAFTALIK", "2026-10-11")).toBe("2026-10-11");
    expect(periodEnd("AYLIK", "2026-02-10")).toBe("2026-02-28");
    expect(periodStart("HAFTALIK", "2026-10-11")).toBe("2026-10-05");
    expect(periodStart("AYLIK", "2026-02-28")).toBe("2026-02-01");
    expect(nextPeriodEnd("AYLIK", "2026-01-31")).toBe("2026-02-28");
    expect(nextPeriodEnd("AYLIK", "2026-12-31")).toBe("2027-01-31");
    expect(nextPeriodEnd("HAFTALIK", "2026-10-11")).toBe("2026-10-18");
    expect(dueAt("2026-10-11").toISOString()).toBe("2026-10-12T12:00:00.000Z");
  });
});

describe("hedef adres", () => {
  it("özel ağ adresleri", () => {
    for (const a of ["10.1.2.3", "127.0.0.1", "192.168.1.1", "172.20.0.1", "169.254.169.254", "100.64.0.1", "::1", "fd00::1", "fe80::1", "::ffff:10.0.0.1", "0.0.0.0"]) {
      expect(isPrivateAddress(a), a).toBe(true);
    }
    for (const a of ["8.8.8.8", "172.32.0.1", "2a00:1450:4001::1"]) expect(isPrivateAddress(a), a).toBe(false);
  });

  it("yalnızca https ve genel adres (geliştirmede serbest)", () => {
    expect(targetProblem("https://alici.example.com/gtts", false)).toBeNull();
    expect(targetProblem("http://alici.example.com/gtts", false)).toBe("Hedef adres https olmalı");
    expect(targetProblem("https://10.0.0.5/x", false)).toBe("Hedef adres özel ağda olamaz");
    expect(targetProblem("https://[::1]/x", false)).toBe("Hedef adres özel ağda olamaz");
    expect(targetProblem("https://localhost/x", false)).toBe("Hedef adres özel ağda olamaz");
    expect(targetProblem("https://a:b@alici.example.com/", false)).toBe("Hedef adres kullanıcı adı ya da parola içeremez");
    expect(targetProblem("ftp://alici.example.com/", true)).toBe("Hedef adres https olmalı");
    expect(targetProblem("http://127.0.0.1:8080/x", true)).toBeNull();
  });

  it("gerçek gönderici: gövde ve başlıklar iletilir; özel adrese çözümlenen ad reddedilir", async () => {
    let gelen: { headers: IncomingHttpHeaders; body: string } | null = null;
    const sunucu = createServer((req, res) => {
      let b = "";
      req.on("data", (c: Buffer) => (b += c.toString()));
      req.on("end", () => {
        gelen = { headers: req.headers, body: b };
        res.writeHead(204).end();
      });
    });
    await new Promise<void>((r) => sunucu.listen(0, "127.0.0.1", r));
    const port = (sunucu.address() as AddressInfo).port;
    try {
      const r = await httpSender({ allowPrivate: true })(`http://127.0.0.1:${port}/al`, Buffer.from("{\"a\":1}"), { "x-gtts-signature": "sha256=ab" });
      expect(r.status).toBe(204);
      expect(gelen!.body).toBe("{\"a\":1}");
      expect(gelen!.headers["x-gtts-signature"]).toBe("sha256=ab");
      await expect(httpSender({ allowPrivate: false })(`http://127.0.0.1:${port}/al`, Buffer.from("x"), {})).rejects.toThrow("https olmalı");
      // Ad çözümlemesi bağlantı anında denetlenir: genel görünen ad özel adrese çözülürse bağlanılmaz.
      const sahteDns: Resolver = (_h, _o, cb) => cb(null, [{ address: "10.0.0.7", family: 4 }]);
      await expect(httpSender({ allowPrivate: false, resolve: sahteDns })("https://alici.example.com/al", Buffer.from("x"), {})).rejects.toThrow(
        "özel ağa çözümleniyor",
      );
    } finally {
      sunucu.close();
    }
  });
});

describe.skipIf(!url)("abonelikler ve gönderim", () => {
  let pool: pg.Pool;
  let db: Db;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let auth: TestAuth;
  const k = { gm: randomUUID(), ayse: randomUUID() };
  const u = { sirket: randomUUID(), a: randomUUID() };
  let istemci: { id: string; api_anahtari: string; imza_anahtari: string };
  let diger: { api_anahtari: string };

  const ext = (anahtar: string, method: "GET" | "POST" | "DELETE", yol: string, payload?: object) =>
    app.inject({ method, url: `/api/v1/ext${yol}`, payload, headers: { authorization: `Bearer ${anahtar}` } });

  /** Gönderimleri kaydeden sahte hedef. */
  function hedef(durum: number | Error = 200) {
    const gelenler: { url: string; body: Buffer; headers: Record<string, string> }[] = [];
    const sender: Sender = async (url, body, headers) => {
      gelenler.push({ url, body, headers });
      if (durum instanceof Error) throw durum;
      return { status: durum };
    };
    return { gelenler, sender };
  }

  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: url });
    await admin.connect();
    await admin.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await admin.end();
    await migrate(url!, () => {});
    pool = new CompanyPool({ connectionString: url });
    db = createDb(pool);
    await pool.query(`INSERT INTO offices (id, ad, kod) VALUES (1, 'İstanbul', 'IST')`);
    for (const [ad, id] of Object.entries(k)) {
      await pool.query(`INSERT INTO employees (id, crm_personel_id, ad_soyad, office_id, ulke, saat_dilimi) VALUES ($1, $2, $2, 1, 'TR', 'Europe/Istanbul')`, [id, ad]);
    }
    await pool.query(`INSERT INTO org_units (id, ad, tur, ust_birim_id, yonetici_id) VALUES ($1, 'Şirket', 'SIRKET', NULL, $2), ($3, 'Ekip A', 'EKIP', $1, $2)`, [u.sirket, k.gm, u.a]);
    await pool.query(`INSERT INTO unit_memberships (employee_id, unit_id, baslangic) VALUES ($1, $2, '2026-01-01')`, [k.ayse, u.a]);
    for (const d of ["2026-10-05", "2026-10-06", "2026-10-12"]) {
      await pool.query(
        `INSERT INTO daily_summaries (employee_id, is_gunu, gelis, cikis, tahmini_cikis, gun_durumu, net_calisma_sn, beklenen_sn, tatil_calismasi_sn, aciklanmamis_sn, gunluk_sinir_asildi)
         VALUES ($1, $2, $3, $4, false, 'NORMAL', $5, $5, 0, 0, false)`,
        [k.ayse, d, new Date(`${d}T06:00:00Z`), new Date(`${d}T15:00:00Z`), 9 * SAAT],
      );
    }

    auth = await createTestAuth();
    app = await buildApp(db, { logger: false }, { userAuth: auth.userAuth });
    const yeni = async (ad: string) => {
      const r = await app.inject({
        method: "POST", url: "/api/v1/api-clients", headers: { authorization: `Bearer ${await auth.userToken("gm")}` },
        payload: { ad, birimler: [u.sirket], rapor_turleri: ["mesai", "zaman"] },
      });
      expect(r.statusCode, r.body).toBe(201);
      return r.json<{ id: string; api_anahtari: string; imza_anahtari: string }>();
    };
    istemci = await yeni("Bordro");
    diger = await yeni("Başka");
  });

  afterAll(async () => {
    await app?.close();
    await pool?.end();
  });

  let haftalik: ReportSubscription;
  let gunluk: ReportSubscription;

  it("abonelik tanımı: tür, adres ve kırılım kuralları", async () => {
    const tanim = (g: object) => ext(istemci.api_anahtari, "POST", "/report-subscriptions", g);
    expect((await tanim({ rapor_turu: "izin", siklik: "HAFTALIK", hedef_url: "https://alici.example.com/gtts" })).statusCode).toBe(403);
    expect((await tanim({ rapor_turu: "mesai", siklik: "HAFTALIK", hedef_url: "http://alici.example.com/gtts" })).statusCode).toBe(400);
    expect((await tanim({ rapor_turu: "mesai", siklik: "HAFTALIK", hedef_url: "https://192.168.1.10/gtts" })).statusCode).toBe(400);
    expect((await tanim({ rapor_turu: "mesai", siklik: "HAFTALIK", hedef_url: "https://alici.example.com/gtts", boyut: "proje" })).statusCode).toBe(400);
    expect((await tanim({ rapor_turu: "mesai", siklik: "YILLIK", hedef_url: "https://alici.example.com/gtts" })).statusCode).toBe(400);

    const r = await tanim({ rapor_turu: "mesai", siklik: "HAFTALIK", hedef_url: "https://alici.example.com/gtts" });
    expect(r.statusCode, r.body).toBe(201);
    haftalik = r.json<ReportSubscription>();
    expect(haftalik).toMatchObject({ rapor_turu: "mesai", siklik: "HAFTALIK", format: "json", aktif: true, boyut: null, dil: "tr" });
    // İlk dönem içinde bulunulan hafta.
    expect(new Date(`${haftalik.sonraki_donem.to}T00:00:00Z`).getUTCDay()).toBe(0);
    gunluk = (await tanim({ rapor_turu: "zaman", siklik: "GUNLUK", hedef_url: "https://alici.example.com/zaman", format: "csv", dil: "en" })).json<ReportSubscription>();
    expect(gunluk.boyut).toBe("musteri");

    const liste = await ext(istemci.api_anahtari, "GET", "/report-subscriptions");
    expect(liste.json<{ abonelikler: ReportSubscription[] }>().abonelikler).toHaveLength(2);
    expect((await ext(diger.api_anahtari, "GET", "/report-subscriptions")).json<{ abonelikler: unknown[] }>().abonelikler).toEqual([]);

    // Testin devamı belirli dönemlerle: haftalık 5–11 Ekim, günlük 12 Ekim.
    await pool.query(`UPDATE report_subscriptions SET sonraki_bitis = '2026-10-11' WHERE id = $1`, [haftalik.id]);
    await pool.query(`UPDATE report_subscriptions SET sonraki_bitis = '2026-10-12' WHERE id = $1`, [gunluk.id]);
  });

  it("dönem kapanınca imzalı gönderim; sıradaki döneme geçilir", async () => {
    const h = hedef(200);
    expect(await deliverReports(db, new Date("2026-10-12T11:59:00Z"), h.sender)).toEqual({ basarili: 0, hatali: 0 });
    expect(await deliverReports(db, new Date("2026-10-12T12:00:00Z"), h.sender)).toEqual({ basarili: 1, hatali: 0 });

    const g = h.gelenler[0]!;
    expect(g.url).toBe("https://alici.example.com/gtts");
    expect(g.headers["content-type"]).toBe("application/json");
    expect(g.headers["x-gtts-period"]).toBe("2026-10-05/2026-10-11");
    expect(g.headers["x-gtts-subscription"]).toBe(haftalik.id);
    const zaman = g.headers["x-gtts-timestamp"]!;
    expect(zaman).toBe(String(Date.parse("2026-10-12T12:00:00Z") / 1000));
    // Alıcının yapacağı doğrulama.
    const beklenen = "sha256=" + createHmac("sha256", istemci.imza_anahtari).update(`${zaman}.${g.body.toString()}`).digest("hex");
    expect(g.headers["x-gtts-signature"]).toBe(beklenen);
    expect(sign(istemci.imza_anahtari, zaman, g.body)).toBe(beklenen);

    const govde = JSON.parse(g.body.toString());
    expect(govde).toMatchObject({ abonelik_id: haftalik.id, gonderim_id: g.headers["x-gtts-delivery"], donem: { from: "2026-10-05", to: "2026-10-11" } });
    expect(govde.rapor.tur).toBe("mesai");
    expect(govde.rapor.veri.toplam).toMatchObject({ calisilan_gun: 2, net_calisma_sn: 18 * SAAT });
    expect(govde.rapor.veri.kisiler).toEqual([]);

    const s = await pool.query(`SELECT to_char(sonraki_bitis, 'YYYY-MM-DD') AS b, deneme FROM report_subscriptions WHERE id = $1`, [haftalik.id]);
    expect(s.rows[0]).toEqual({ b: "2026-10-18", deneme: 0 });
    // Aynı dönem yeniden gönderilmez.
    expect(await deliverReports(db, new Date("2026-10-12T13:00:00Z"), h.sender)).toEqual({ basarili: 0, hatali: 0 });
  });

  it("başarısız gönderim yeniden denenir; beşinci denemeden sonra vazgeçilir", async () => {
    const h = hedef(503);
    let simdi = Date.parse("2026-10-13T12:00:00Z");
    expect(await deliverReports(db, new Date(simdi), h.sender)).toEqual({ basarili: 0, hatali: 1 });
    // CSV, istemcinin seçtiği dille.
    expect(h.gelenler[0]!.headers["content-type"]).toBe("text/csv; charset=utf-8");
    expect(h.gelenler[0]!.body.toString().replace(/^﻿/, "").split("\r\n")[0]).toMatch(/^Customer;Total \(h\);People;Share \(%\)/);
    // 15 dk dolmadan denenmez.
    expect(await deliverReports(db, new Date(simdi + 14 * 60_000), h.sender)).toEqual({ basarili: 0, hatali: 0 });
    for (const dk of [15, 60, 240, 960]) {
      simdi += dk * 60_000;
      expect(await deliverReports(db, new Date(simdi), h.sender)).toEqual({ basarili: 0, hatali: 1 });
    }
    expect(h.gelenler).toHaveLength(5);
    const s = await pool.query(`SELECT to_char(sonraki_bitis, 'YYYY-MM-DD') AS b, deneme, sonraki_deneme FROM report_subscriptions WHERE id = $1`, [gunluk.id]);
    expect(s.rows[0]).toEqual({ b: "2026-10-13", deneme: 0, sonraki_deneme: null });

    const r = await ext(istemci.api_anahtari, "GET", `/report-subscriptions/${gunluk.id}/deliveries`);
    expect(r.statusCode).toBe(200);
    const g = r.json<{ gonderimler: ReportDelivery[] }>().gonderimler;
    expect(g.map((x) => [x.deneme, x.durum, x.http_kodu, x.son_deneme])).toEqual([
      [5, "HATA", 503, true], [4, "HATA", 503, false], [3, "HATA", 503, false], [2, "HATA", 503, false], [1, "HATA", 503, false],
    ]);
    expect(g[0]).toMatchObject({ donem: { from: "2026-10-12", to: "2026-10-12" }, hata: "Hedef 503 döndü" });
    expect((await ext(diger.api_anahtari, "GET", `/report-subscriptions/${gunluk.id}/deliveries`)).statusCode).toBe(404);
  });

  it("bağlantı hatası kaydedilir; durdurulan abonelik ve iptal edilen istemci gönderilmez", async () => {
    const h = hedef(new Error("connect ECONNREFUSED"));
    expect(await deliverReports(db, new Date("2026-10-14T12:00:00Z"), h.sender)).toEqual({ basarili: 0, hatali: 1 });
    const d = await pool.query(`SELECT http_kodu, hata FROM report_deliveries WHERE subscription_id = $1 ORDER BY zaman DESC LIMIT 1`, [gunluk.id]);
    expect(d.rows[0]).toEqual({ http_kodu: null, hata: "connect ECONNREFUSED" });

    expect((await ext(diger.api_anahtari, "DELETE", `/report-subscriptions/${gunluk.id}`)).statusCode).toBe(404);
    const r = await ext(istemci.api_anahtari, "DELETE", `/report-subscriptions/${gunluk.id}`);
    expect(r.json<ReportSubscription>().aktif).toBe(false);
    const tamam = hedef(200);
    expect(await deliverReports(db, new Date("2026-10-15T12:00:00Z"), tamam.sender)).toEqual({ basarili: 0, hatali: 0 });

    // Haftalık abonelik 12–18 Ekim'i gönderebilir, ama istemci iptal edilince gönderim durur.
    await app.inject({ method: "DELETE", url: `/api/v1/api-clients/${istemci.id}`, headers: { authorization: `Bearer ${await auth.userToken("gm")}` } });
    expect(await deliverReports(db, new Date("2026-10-19T12:00:00Z"), tamam.sender)).toEqual({ basarili: 0, hatali: 0 });
    expect(tamam.gelenler).toEqual([]);
  });
});
