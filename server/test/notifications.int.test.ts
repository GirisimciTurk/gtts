/**
 * Anlık bildirimler: üretim (en yakın yönetici + vekil, İK'ya yasal sınırlar, tatil hatırlatması,
 * tekrar yok), CRM listesi / okundu ve ajanın imleçli çekişi. TEST_DATABASE_URL tanımlı değilse atlanır.
 *
 * Örgüt: Departman (yönetici: ust) ⊃ Ekip A (yönetici: lider; üyeler ali, ayse, lider).
 * lider'in vekili: vekil. ik: İK rolüyle görülen kişi. Gün: 2 Aralık 2026 Çarşamba, mesai 09:00–18:00.
 */
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { createDb, type Db } from "../src/db/client.js";
import { migrate } from "../src/db/migrate.js";
import { generateNotifications } from "../src/jobs/notifications.js";
import { createTestAuth, registerDevice, type RegisteredDevice, type TestAuth } from "./helpers/auth.js";

const url = process.env.TEST_DATABASE_URL;
const at = (hhmm: string) => new Date(`2026-12-02T${hhmm}:00+03:00`);

describe.skipIf(!url)("anlık bildirimler", () => {
  let pool: pg.Pool;
  let db: Db;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let auth: TestAuth;
  let liderCihaz: RegisteredDevice;
  const kisiler = ["ali", "ayse", "lider", "vekil", "ust", "ik"] as const;
  type Kisi = (typeof kisiler)[number];
  const id = Object.fromEntries(kisiler.map((k) => [k, randomUUID()])) as Record<Kisi, string>;
  const ad = (k: Kisi) => k.charAt(0).toUpperCase() + k.slice(1);

  const call = async (kim: Kisi, method: "GET" | "POST", path: string, payload?: object, claims?: object) =>
    app.inject({
      method,
      url: `/api/v1${path}`,
      headers: { authorization: `Bearer ${await auth.userToken(kim, claims as Record<string, unknown>)}` },
      payload,
    });
  const bildirimler = async (kim: Kisi) =>
    (await pool.query(`SELECT tur, anahtar, baslik, govde FROM notifications WHERE alici_id = $1 ORDER BY sira`, [id[kim]])).rows as {
      tur: string;
      anahtar: string;
      baslik: string;
      govde: string;
    }[];

  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: url });
    await admin.connect();
    await admin.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await admin.end();
    await migrate(url!, () => {});
    pool = new pg.Pool({ connectionString: url });
    db = createDb(pool);
    await pool.query(`INSERT INTO offices (id, ad, kod) VALUES (1, 'Merkez', 'IST')`);
    for (const k of kisiler) {
      await pool.query(
        `INSERT INTO employees (id, crm_personel_id, ad_soyad, mesai_baslangic, mesai_bitis, office_id)
         VALUES ($1, $2, $3, '09:00', '18:00', 1)`,
        [id[k], k, ad(k)],
      );
    }
    const dep = randomUUID();
    const ekip = randomUUID();
    await pool.query(`INSERT INTO org_units (id, ad, tur, yonetici_id) VALUES ($1, 'Departman', 'DEPARTMAN', $2)`, [dep, id.ust]);
    await pool.query(`INSERT INTO org_units (id, ad, tur, ust_birim_id, yonetici_id) VALUES ($1, 'Ekip A', 'EKIP', $2, $3)`, [ekip, dep, id.lider]);
    for (const k of ["ali", "ayse", "lider"] as const) {
      await pool.query(`INSERT INTO unit_memberships (employee_id, unit_id, baslangic) VALUES ($1, $2, '2026-01-01')`, [id[k], ekip]);
    }
    await pool.query(
      `INSERT INTO delegations (id, veren_id, vekil_id, baslangic, bitis) VALUES ($1, $2, $3, '2026-01-01', '2030-01-01')`,
      [randomUUID(), id.lider, id.vekil],
    );
    auth = await createTestAuth();
    app = await buildApp(db, { logger: false }, { userAuth: auth.userAuth, agentAuth: auth.agentAuth });
    liderCihaz = await registerDevice(app, auth, "lider");
    // İK rolü CRM token'ında görülünce kaydedilir.
    expect((await call("ik", "GET", "/notifications", undefined, { roller: ["IK"] })).statusCode).toBe(200);
  });

  afterAll(async () => {
    await app?.close();
    await pool?.end();
  });

  it("geç gelme en yakın yöneticiye ve vekiline gider; zincirin üstüne gitmez", async () => {
    const r = await generateNotifications(db, at("09:30"));
    expect(r.hatali).toBe(0);
    const lider = await bildirimler("lider");
    expect(lider.map((b) => b.baslik)).toEqual(["Geç gelme: Ali", "Geç gelme: Ayse"]);
    expect(lider[0]).toMatchObject({ tur: "ISTISNA", govde: "Beklenen 09:00; henüz gelmedi" });
    expect((await bildirimler("vekil")).map((b) => b.baslik)).toEqual(["Geç gelme: Ali", "Geç gelme: Ayse"]);
    // Ekibin yöneticisi lider olduğundan lider'in yöneticisi bir üst birimdedir.
    expect((await bildirimler("ust")).map((b) => b.baslik)).toEqual(["Geç gelme: Lider"]);
    expect(await bildirimler("ali")).toEqual([]);
  });

  it("İK, onaylanmamış tatil takvimleri için haftalık hatırlatma alır; geç gelme İK'ya gitmez", async () => {
    const ik = await bildirimler("ik");
    expect(ik.every((b) => b.tur === "TATIL_TAKVIMI")).toBe(true);
    expect(ik.map((b) => b.anahtar)).toEqual(["tatil:2026:TR:2026-W49", "tatil:2027:TR:2026-W49"]);
    expect(ik[1]!.govde).toContain("2027 Türkiye tatil takvimi onaylanmadı");
  });

  it("aynı olay ikinci kez bildirilmez; 11:00'den sonra plan yok eklenir", async () => {
    expect((await generateNotifications(db, at("09:40"))).olusan).toBe(0);
    const r = await generateNotifications(db, at("11:30"));
    // ali, ayse → lider + vekil; lider → ust.
    expect(r.olusan).toBe(5);
    expect((await bildirimler("lider")).map((b) => b.baslik).slice(2)).toEqual(["Plan yok: Ali", "Plan yok: Ayse"]);
  });

  it("yıllık fazla çalışma ön uyarısı yöneticiye, vekile ve İK'ya bir kez gider", async () => {
    // 15 hafta × 60 saat: haftalık 45 saati aşan 225 saat (ön uyarı 220).
    for (let w = 0; w < 15; w++) {
      const gun = new Date(Date.UTC(2026, 0, 5 + w * 7)).toISOString().slice(0, 10);
      await pool.query(
        `INSERT INTO daily_summaries (employee_id, is_gunu, gun_durumu, net_calisma_sn) VALUES ($1, $2, 'NORMAL', $3)`,
        [id.ali, gun, 60 * 3600],
      );
    }
    expect((await generateNotifications(db, at("12:00"))).olusan).toBe(3);
    for (const k of ["lider", "vekil", "ik"] as const) {
      const son = (await bildirimler(k)).at(-1)!;
      expect(son).toMatchObject({
        baslik: "Yıllık fazla çalışma ön uyarısı: Ali",
        govde: "Bu yıl 225 saat (ön uyarı 220, sınır 270 saat)",
        anahtar: `istisna:${id.ali}:2026:YILLIK_TAVAN:${220 * 3600}`,
      });
    }
    expect((await generateNotifications(db, at("12:10"))).olusan).toBe(0);
  });

  it("CRM listesi yalnızca kendi bildirimlerini gösterir; okundu işaretlenir", async () => {
    const res = await call("lider", "GET", "/notifications");
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.okunmamis_sayisi).toBe(5);
    expect(body.bildirimler.map((b: { baslik: string }) => b.baslik)[0]).toBe("Yıllık fazla çalışma ön uyarısı: Ali");
    expect(body.bildirimler.at(-1)).toMatchObject({
      baslik: "Geç gelme: Ali",
      okundu: null,
      baglanti: { ekran: "istisnalar", tarih: "2026-12-02", employee_id: id.ali, istisna: "GEC_GELME" },
    });

    const ilk = body.bildirimler.at(-1).id;
    // Başkasının bildirimi işaretlenemez.
    expect((await call("vekil", "POST", "/notifications/read", { idler: [ilk] })).json()).toEqual({ isaretlenen: 0, okunmamis_sayisi: 5 });
    expect((await call("lider", "POST", "/notifications/read", { idler: [ilk] })).json()).toEqual({ isaretlenen: 1, okunmamis_sayisi: 4 });
    const okunmamis = (await call("lider", "GET", "/notifications?okunmamis=true")).json();
    expect(okunmamis.bildirimler).toHaveLength(4);
    expect((await call("lider", "POST", "/notifications/read", { idler: [ilk], hepsi: true })).statusCode).toBe(400);
    expect((await call("lider", "POST", "/notifications/read", {})).statusCode).toBe(400);
  });

  it("ajan imleçle yalnızca yeni ve okunmamış bildirimleri alır", async () => {
    const get = (q = "") => app.inject({ method: "GET", url: `/api/v1/agent/notifications${q}`, headers: liderCihaz.headers });
    const ilk = await get();
    expect(ilk.statusCode).toBe(200);
    expect(ilk.json().bildirimler).toEqual([]);
    const imlec = ilk.json().imlec as number;
    expect(imlec).toBeGreaterThan(0);
    expect((await get(`?sonra=${imlec}`)).json()).toEqual({ bildirimler: [], imlec });

    // Yeni gün: geç gelme (ali, ayse). Biri CRM'de okunursa ajanda gösterilmez.
    await generateNotifications(db, new Date("2026-12-03T06:30:00Z"));
    const yeni = (await pool.query(`SELECT id, baslik FROM notifications WHERE alici_id = $1 AND sira > $2 ORDER BY sira`, [id.lider, imlec])).rows;
    expect(yeni.map((r) => r.baslik)).toEqual(["Geç gelme: Ali", "Geç gelme: Ayse"]);
    await call("lider", "POST", "/notifications/read", { idler: [yeni[0].id] });

    const sonraki = (await get(`?sonra=${imlec}`)).json();
    expect(sonraki.bildirimler).toEqual([{ id: yeni[1].id, tur: "ISTISNA", baslik: "Geç gelme: Ayse", govde: "Beklenen 09:00; henüz gelmedi" }]);
    expect(sonraki.imlec).toBeGreaterThan(imlec);
    expect((await get(`?sonra=${sonraki.imlec}`)).json().bildirimler).toEqual([]);
  });

  it("İK rolü artık görülmeyen kişiye İK bildirimi gitmez", async () => {
    await call("ik", "GET", "/notifications");
    const { rows } = await pool.query(`SELECT ik_rolu_goruldu FROM employees WHERE id = $1`, [id.ik]);
    expect(rows[0].ik_rolu_goruldu).toBeNull();
  });
});
