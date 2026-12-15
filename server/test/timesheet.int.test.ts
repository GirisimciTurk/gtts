/**
 * Aylık puantaj onayı: çalışan ay bitince puantajını onaylar ya da itiraz eder; karar puantajın özetine
 * bağlıdır, puantaj değişince yeniden istenir. CRM listesi ve ay sonu hatırlatması.
 * TEST_DATABASE_URL tanımlı değilse atlanır; veritabanı sıfırlanır.
 */
import { createHash, randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { CompanyPool, createDb } from "../src/db/client.js";
import { migrate } from "../src/db/migrate.js";
import { businessDayOf, zonedToUtc } from "../src/compute/tz.js";
import { generateNotifications } from "../src/jobs/notifications.js";
import { createTestAuth, registerDevice, type RegisteredDevice, type TestAuth } from "./helpers/auth.js";

const url = process.env.TEST_DATABASE_URL;
const TZ = "Europe/Istanbul";
const AY = "2026-11";

describe.skipIf(!url)("aylık puantaj onayı", () => {
  let pool: pg.Pool;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let auth: TestAuth;
  let ali: RegisteredDevice;
  const id = { ali: randomUUID(), ayse: randomUUID(), ik: randomUUID(), yeni: randomUUID() };
  const device = randomUUID();
  const bugun = businessDayOf(new Date(), TZ);

  const call = (method: "GET" | "POST", path: string, payload?: object) =>
    app.inject({ method, url: `/api/v1${path}`, headers: ali.headers, ...(payload ? { payload } : {}) });
  const durum = async (ay = AY) => (await call("GET", `/agent/timesheet?ay=${ay}`)).json();
  const at = (tarih: string, hhmm: string) => zonedToUtc(tarih, hhmm, TZ);
  const olay = (tip: string, zaman: Date) =>
    pool.query(`INSERT INTO agent_events (event_uuid, employee_id, device_id, tip, cihaz_zamani, office_id) VALUES ($1, $2, $3, $4, $5, 1)`, [
      randomUUID(),
      id.ali,
      device,
      tip,
      zaman,
    ]);
  async function gun(tarih: string, gelis: string, cikis: string) {
    await olay("UNLOCK", at(tarih, gelis));
    for (let t = at(tarih, gelis).getTime() + 5 * 60_000; t < at(tarih, cikis).getTime(); t += 5 * 60_000) await olay("HEARTBEAT", new Date(t));
    await olay("LOCK", at(tarih, cikis));
  }
  const kararlar = async () => (await pool.query(`SELECT karar, ozet, icerik, itiraz FROM timesheet_approvals WHERE employee_id = $1 ORDER BY zaman`, [id.ali])).rows;

  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: url });
    await admin.connect();
    await admin.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await admin.end();
    await migrate(url!, () => {});
    pool = new CompanyPool({ connectionString: url });
    await pool.query(`INSERT INTO offices (id, ad) VALUES (1, 'Merkez')`);
    await pool.query(
      `INSERT INTO employees (id, crm_personel_id, office_id, mesai_baslangic, mesai_bitis, ad_soyad, ise_giris) VALUES
         ($1, 'CRM-1', 1, '09:00', '18:00', 'Ali Kaya', NULL), ($2, 'CRM-2', 1, '09:00', '18:00', 'Ayşe Demir', NULL),
         ($3, 'IK-1', 1, '09:00', '18:00', 'İnsan Kaynakları', NULL), ($4, 'CRM-4', 1, '09:00', '18:00', 'Yeni Gelen', $5)`,
      [id.ali, id.ayse, id.ik, id.yeni, `${bugun.slice(0, 7)}-01`],
    );
    await gun("2026-11-02", "09:25", "17:30");
    await gun("2026-11-03", "08:55", "18:05");
    auth = await createTestAuth();
    app = await buildApp(createDb(pool), { logger: false }, { userAuth: auth.userAuth, agentAuth: auth.agentAuth });
    ali = await registerDevice(app, auth, "CRM-1");
  });

  afterAll(async () => {
    await app?.close();
    await pool?.end();
  });

  it("bitmemiş ay onaylanamaz", async () => {
    const ay = bugun.slice(0, 7);
    const d = await durum(ay);
    expect(d).toMatchObject({ ay, durum: "HAZIR_DEGIL", ozet: null, son_karar: null });
    const res = await call("POST", "/agent/timesheet", { ay, ozet: "0".repeat(64), karar: "ONAY" });
    expect(res.statusCode).toBe(409);
  });

  it("biten ay onay bekler; onay özete bağlanır ve denetim kaydına yazılır", async () => {
    const d = await durum();
    expect(d).toMatchObject({ durum: "BEKLIYOR", son_karar: null });
    expect(d.ozet).toMatch(/^[0-9a-f]{64}$/);

    // Başka bir puantajın özetiyle karar verilemez.
    expect((await call("POST", "/agent/timesheet", { ay: AY, ozet: "a".repeat(64), karar: "ONAY" })).statusCode).toBe(409);
    // Onayda gerekçe yazılmaz, itirazda yazılır.
    expect((await call("POST", "/agent/timesheet", { ay: AY, ozet: d.ozet, karar: "ONAY", itiraz: "gerek yok" })).statusCode).toBe(400);
    expect((await call("POST", "/agent/timesheet", { ay: AY, ozet: d.ozet, karar: "ITIRAZ" })).statusCode).toBe(400);

    const res = await call("POST", "/agent/timesheet", { ay: AY, ozet: d.ozet, karar: "ONAY" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ durum: "ONAYLANDI", ozet: d.ozet, son_karar: { karar: "ONAY", ozet: d.ozet, itiraz: null } });

    const [k] = await kararlar();
    expect(createHash("sha256").update(k.icerik, "utf8").digest("hex")).toBe(d.ozet);
    const icerik = JSON.parse(k.icerik);
    expect(icerik).toMatchObject({ surum: 1, calisan: id.ali, ay: AY });
    expect(icerik.gunler).toHaveLength(30);
    const audit = await pool.query(`SELECT islem, ayrinti FROM audit_log WHERE hedef = $1 AND islem LIKE 'PUANTAJ_%'`, [`employee:${id.ali}`]);
    expect(audit.rows).toEqual([{ islem: "PUANTAJ_ONAY", ayrinti: { ay: AY, ozet: d.ozet } }]);

    // Aynı karar yinelenirse yeni satır yazılmaz.
    expect((await call("POST", "/agent/timesheet", { ay: AY, ozet: d.ozet, karar: "ONAY" })).statusCode).toBe(200);
    expect(await kararlar()).toHaveLength(1);
  });

  it("onaydan sonra puantaj değişirse yeniden karar istenir; itiraz gerekçesiyle kaydedilir", async () => {
    const once = await durum();
    // Geç gelen kayıt: 4 Kasım'da da çalışılmış.
    await gun("2026-11-04", "09:00", "18:00");
    const d = await durum();
    expect(d.durum).toBe("DEGISTI");
    expect(d.ozet).not.toBe(once.ozet);
    expect(d.son_karar).toMatchObject({ karar: "ONAY", ozet: once.ozet });

    // Eski özetle verilen karar reddedilir.
    expect((await call("POST", "/agent/timesheet", { ay: AY, ozet: once.ozet, karar: "ONAY" })).statusCode).toBe(409);

    const res = await call("POST", "/agent/timesheet", { ay: AY, ozet: d.ozet, karar: "ITIRAZ", itiraz: "  5 Kasım'da müşterideydim  " });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ durum: "ITIRAZ", son_karar: { karar: "ITIRAZ", itiraz: "5 Kasım'da müşterideydim" } });
    expect((await kararlar()).map((k) => k.karar)).toEqual(["ONAY", "ITIRAZ"]);
  });

  it("bekleyen düzeltme talebi sonuçlanmadan karar verilmez", async () => {
    const res = await call("POST", "/agent/corrections", {
      tarih: "2026-11-05",
      gelis: at("2026-11-05", "09:00").toISOString(),
      cikis: at("2026-11-05", "18:00").toISOString(),
      gerekce: "Müşterideydim",
    });
    expect(res.statusCode).toBe(201);
    expect(await durum()).toMatchObject({ durum: "DUZELTME_BEKLIYOR", ozet: null });
    expect((await call("POST", "/agent/timesheet", { ay: AY, ozet: "b".repeat(64), karar: "ONAY" })).statusCode).toBe(409);

    await pool.query(`UPDATE corrections SET durum = 'ONAYLANDI', karar_zamani = now(), onaylayan = $2 WHERE id = $1`, [res.json().id, id.ayse]);
    const d = await durum();
    expect(d.durum).toBe("DEGISTI");
    expect((await call("POST", "/agent/timesheet", { ay: AY, ozet: d.ozet, karar: "ONAY" })).json().durum).toBe("ONAYLANDI");
  });

  it("CRM: İK herkesin son kararını görür; yetkisiz kişi kimseyi görmez", async () => {
    const get = async (kim: string, claims?: Record<string, unknown>) =>
      app.inject({ method: "GET", url: `/api/v1/timesheets?ay=${AY}`, headers: { authorization: `Bearer ${await auth.userToken(kim, claims)}` } });
    const ik = await get("IK-1", { roller: ["IK"] });
    expect(ik.statusCode).toBe(200);
    const kisiler = ik.json().kisiler as { calisan: { crm_personel_id: string }; karar: string | null }[];
    // Kasım'dan sonra işe giren listede yok; karar vermeyen önce gelir.
    expect(kisiler.map((k) => [k.calisan.crm_personel_id, k.karar])).toEqual([
      ["CRM-2", null],
      ["CRM-1", "ONAY"],
    ]);
    const ayse = await get("CRM-2");
    expect(ayse.statusCode).toBe(200);
    expect(ayse.json().kisiler).toEqual([]);
  });

  it("ay sonu hatırlatması: karar vermeyene bir kez, ayın 3'ünden itibaren", async () => {
    const db = createDb(pool);
    const puantaj = async () =>
      (await pool.query(`SELECT alici_id, anahtar, baglanti FROM notifications WHERE tur = 'PUANTAJ' ORDER BY alici_id`)).rows;
    // Karar masaüstünden verilir: Kasım bitmeden cihazı kayıtlı olanlara gider. Ali'nin cihazı Kasım'da,
    // Ayşe'ninki Ekim'de kayıtlı; İK çalışanının cihazı Aralık'ta kuruldu.
    await pool.query(`UPDATE devices SET kayit_zamani = '2026-11-01T09:00:00+03:00' WHERE employee_id = $1`, [id.ali]);
    const cihaz = (kim: string, zaman: string) =>
      pool.query(`INSERT INTO devices (id, employee_id, platform, sahiplik, sertifika_parmakizi, kayit_zamani) VALUES ($1, $2, 'linux', 'SIRKET', $3, $4)`, [
        randomUUID(), kim, randomUUID(), zaman,
      ]);
    await cihaz(id.ayse, "2026-10-15T09:00:00+03:00");
    await cihaz(id.ik, "2026-12-01T10:00:00+03:00");
    await cihaz(id.yeni, "2026-11-20T10:00:00+03:00");

    await generateNotifications(db, at("2026-12-02", "12:00"));
    expect(await puantaj()).toEqual([]);

    await generateNotifications(db, at("2026-12-03", "12:00"));
    await generateNotifications(db, at("2026-12-04", "12:00"));
    const list = await puantaj();
    // Ali kararını verdi; SyncHUB'ı Aralık'ta kuran ve Aralık'ta işe giren hatırlatılmaz.
    expect(list).toEqual([{ alici_id: id.ayse, anahtar: `puantaj:${AY}`, baglanti: { ekran: "gecmis", ay: AY } }]);
  });
});
