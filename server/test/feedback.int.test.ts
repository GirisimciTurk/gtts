/**
 * Sorun bildirimleri (POST /agent/feedback, POST /me/feedback, /admin/feedback), gerçek PostgreSQL'e karşı.
 * TEST_DATABASE_URL yoksa atlanır.
 */
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { z } from "zod";
import type { AdminIssueReportsResponse } from "@gtts/api";
import { buildApp } from "../src/app.js";
import { CompanyPool, createDb } from "../src/db/client.js";
import { migrate } from "../src/db/migrate.js";
import { createTestAuth, registerDevice, type RegisteredDevice, type TestAuth } from "./helpers/auth.js";

const url = process.env.TEST_DATABASE_URL;
type Liste = z.infer<typeof AdminIssueReportsResponse>;

describe.skipIf(!url)("sorun bildirimleri", () => {
  let pool: pg.Pool;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let auth: TestAuth;
  let laptop: RegisteredDevice;
  const ayse = randomUUID();
  const yonetici = randomUUID();

  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: url });
    await admin.connect();
    await admin.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await admin.end();
    await migrate(url!, () => {});
    pool = new CompanyPool({ connectionString: url });
    await pool.query(
      `INSERT INTO employees (id, crm_personel_id, ad_soyad) VALUES ($1, 'P-0001', 'Ayşe Yılmaz'), ($2, 'P-0009', 'Sistem Yöneticisi')`,
      [ayse, yonetici],
    );
    auth = await createTestAuth();
    app = await buildApp(createDb(pool), { logger: false }, { userAuth: auth.userAuth, agentAuth: auth.agentAuth });
    laptop = await registerDevice(app, auth, "P-0001", { cihaz_adi: "dizustu", platform: "windows" });
  });

  afterAll(async () => {
    await app?.close();
    await pool?.end();
  });

  const kullanici = async (crm: string, roller: string[] = []) => ({ authorization: `Bearer ${await auth.userToken(crm, { roller })}` });
  const liste = async (durum = "ACIK") => {
    const res = await app.inject({ method: "GET", url: `/api/v1/admin/feedback?durum=${durum}`, headers: await kullanici("P-0009", ["SISTEM_YONETICISI"]) });
    expect(res.statusCode).toBe(200);
    return res.json() as Liste;
  };

  it("masaüstünden ve panelden bildirilir; yönetici görür ve kapatır", async () => {
    const m = await app.inject({
      method: "POST",
      url: "/api/v1/agent/feedback",
      headers: { ...laptop.headers, "user-agent": "gtts-agent/0.1.200" },
      payload: { aciklama: "Tepsi simgesi gri kalıyor", tanilama: { surum: "0.1.200", sunucuya_bagli: false, son_uyarilar: ["gönderim başarısız"] } },
    });
    expect(m.statusCode).toBe(201);
    const p = await app.inject({
      method: "POST",
      url: "/api/v1/me/feedback",
      headers: await kullanici("P-0001"),
      payload: { aciklama: "Haftalık görünüm boş", tanilama: { tarayici: "Firefox", ekran: "390x844" } },
    });
    expect(p.statusCode).toBe(201);

    const l = await liste();
    expect(l.acik_sayisi).toBe(2);
    expect(l.bildirimler.map((b) => b.aciklama)).toEqual(["Haftalık görünüm boş", "Tepsi simgesi gri kalıyor"]);
    expect(l.bildirimler[1]).toMatchObject({
      kaynak: "MASAUSTU",
      kisi: { employee_id: ayse, crm_personel_id: "P-0001", ad_soyad: "Ayşe Yılmaz" },
      cihaz: { id: laptop.deviceId, cihaz_adi: "dizustu", platform: "windows", ajan_surumu: "0.1.200" },
      tanilama: { surum: "0.1.200", sunucuya_bagli: false },
      kapanis: null,
    });
    expect(l.bildirimler[0]).toMatchObject({ kaynak: "PANEL", cihaz: null, tanilama: { tarayici: "Firefox" } });

    const id = l.bildirimler[1]!.id;
    const k = await app.inject({
      method: "POST",
      url: `/api/v1/admin/feedback/${id}/close`,
      headers: await kullanici("P-0009", ["SISTEM_YONETICISI"]),
      payload: { not: "Güvenlik duvarı açıldı" },
    });
    expect(k.statusCode).toBe(204);
    const tekrar = await app.inject({
      method: "POST",
      url: `/api/v1/admin/feedback/${id}/close`,
      headers: await kullanici("P-0009", ["SISTEM_YONETICISI"]),
      payload: {},
    });
    expect(tekrar.statusCode).toBe(409);

    expect((await liste()).bildirimler.map((b) => b.id)).not.toContain(id);
    const hepsi = await liste("HEPSI");
    expect(hepsi.acik_sayisi).toBe(1);
    expect(hepsi.bildirimler.find((b) => b.id === id)!.kapanis).toMatchObject({ kapatan: "Sistem Yöneticisi", not: "Güvenlik duvarı açıldı" });

    // Bildiren kişiye bir kez bildirim gider: masaüstü bildirim kutusunda ve panelde.
    const kutu = (await app.inject({ method: "GET", url: "/api/v1/agent/notifications/inbox", headers: laptop.headers })).json();
    expect(kutu.bildirimler).toEqual([
      expect.objectContaining({
        tur: "SORUN_BILDIRIMI",
        baslik: "Sorun bildiriminiz kapatıldı",
        govde: "Güvenlik duvarı açıldı · Tepsi simgesi gri kalıyor",
        baglanti: { ekran: "sorun-bildirimleri", bildirim_id: id },
        okundu: null,
      }),
    ]);
    const panel = (await app.inject({ method: "GET", url: "/api/v1/notifications", headers: await kullanici("P-0001") })).json();
    expect(panel.bildirimler.map((b: { tur: string }) => b.tur)).toEqual(["SORUN_BILDIRIMI"]);
  });

  it("yönetici olmayan listeyi göremez; boş ya da çok büyük bildirim reddedilir", async () => {
    const res = await app.inject({ method: "GET", url: "/api/v1/admin/feedback", headers: await kullanici("P-0001") });
    expect(res.statusCode).toBe(403);
    const bos = await app.inject({ method: "POST", url: "/api/v1/me/feedback", headers: await kullanici("P-0001"), payload: { aciklama: "  " } });
    expect(bos.statusCode).toBe(400);
    const buyuk = await app.inject({
      method: "POST",
      url: "/api/v1/me/feedback",
      headers: await kullanici("P-0001"),
      payload: { aciklama: "Büyük tanılama", tanilama: { gunluk: "x".repeat(70_000) } },
    });
    expect(buyuk.statusCode).toBe(413);
  });

  it("kişi başına günde en fazla 10 bildirim", async () => {
    const h = await kullanici("P-0001");
    const gonder = () => app.inject({ method: "POST", url: "/api/v1/me/feedback", headers: h, payload: { aciklama: "Yine sorun var" } });
    const kodlar: number[] = [];
    for (let i = 0; i < 9; i++) kodlar.push((await gonder()).statusCode);
    // Önceki testten 2 bildirim var: 8'i kabul edilir, sonrası 429.
    expect(kodlar).toEqual([201, 201, 201, 201, 201, 201, 201, 201, 429]);
  });
});
