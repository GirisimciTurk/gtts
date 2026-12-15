/**
 * Günlük hesaplama işi, "Benim günüm" ve "Canlı durum" entegrasyon testi.
 * TEST_DATABASE_URL tanımlı değilse atlanır; veritabanı sıfırlanır.
 */
import { randomUUID } from "node:crypto";
import pg from "pg";
import type { FastifyBaseLogger } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { CompanyPool, createDb, type Db } from "../src/db/client.js";
import { migrate } from "../src/db/migrate.js";
import { runDailyCompute } from "../src/jobs/daily-compute.js";
import { zonedToUtc } from "../src/compute/tz.js";
import { enqueueDays } from "../src/compute/queue.js";
import { createTestAuth, registerDevice, type RegisteredDevice, type TestAuth } from "./helpers/auth.js";
import { openCollection } from "./helpers/toplama.js";

const url = process.env.TEST_DATABASE_URL;
const TZ = "Europe/Istanbul";
const GUN = "2026-11-30"; // Pazartesi

const at = (hhmm: string, date = GUN) => zonedToUtc(date, hhmm, TZ).toISOString();

describe.skipIf(!url)("günlük hesaplama, Benim günüm, Canlı durum", () => {
  let pool: pg.Pool;
  let db: Db;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let auth: TestAuth;
  const devices: Record<"d1" | "d2", RegisteredDevice> = {} as never;

  const id = {
    sirket: randomUUID(),
    dept: randomUUID(),
    ekipA: randomUUID(),
    ekipB: randomUUID(),
    e1: randomUUID(),
    e2: randomUUID(),
    e3: randomUUID(),
    mudur: randomUUID(),
    ofisMuduru: randomUUID(),
    ik: randomUUID(),
  };

  async function get(path: string, sub: string, extra: Record<string, unknown> = {}) {
    return app.inject({ method: "GET", url: `/api/v1${path}`, headers: { authorization: `Bearer ${await auth.userToken(sub, extra)}` } });
  }

  async function send(d: "d1" | "d2", events: { tip: string; cihaz_zamani: string }[]) {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/agent/events",
      headers: devices[d].headers,
      payload: {
        device_id: devices[d].deviceId,
        gonderim_zamani: new Date().toISOString(),
        events: events.map((e) => ({ event_uuid: randomUUID(), ...e })),
      },
    });
    expect(res.statusCode).toBe(202);
  }

  /** [from, to) arasında 5 dakikada bir HEARTBEAT. */
  function heartbeats(fromIso: string, toIso: string) {
    const out = [];
    for (let t = Date.parse(fromIso) + 300_000; t < Date.parse(toIso); t += 300_000) {
      out.push({ tip: "HEARTBEAT", cihaz_zamani: new Date(t).toISOString() });
    }
    return out;
  }

  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: url });
    await admin.connect();
    await admin.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await admin.end();
    await migrate(url!, () => {});

    pool = new CompanyPool({ connectionString: url });
    db = createDb(pool);
    const q = (text: string, values: unknown[] = []) => pool.query(text, values);

    await q(`INSERT INTO offices (id, ad, ogle_baslangic, ogle_bitis) VALUES (1, 'Merkez', '12:00', '14:00'), (2, 'Şube', '12:00', '14:00')`);
    const people: [string, string, number][] = [
      [id.e1, "CRM-1", 1],
      [id.e2, "CRM-2", 1],
      [id.e3, "CRM-3", 2],
      [id.mudur, "CRM-M", 1],
      [id.ofisMuduru, "CRM-OM", 1],
      [id.ik, "CRM-IK", 2],
    ];
    for (const [pid, crm, office] of people) {
      await q(
        `INSERT INTO employees (id, crm_personel_id, mesai_baslangic, mesai_bitis, office_id, ise_giris)
         VALUES ($1, $2, '09:00', '18:00', $3, '2026-01-01')`,
        [pid, crm, office],
      );
    }
    await openCollection(pool, people.map(([pid]) => pid));
    await q(`UPDATE offices SET mudur_id = $1 WHERE id = 1`, [id.ofisMuduru]);
    await q(
      `INSERT INTO org_units (id, ad, tur, ust_birim_id, yonetici_id) VALUES
         ($1, 'Şirket', 'SIRKET', NULL, NULL),
         ($2, 'Yazılım', 'DEPARTMAN', $1, $5),
         ($3, 'Ekip A', 'EKIP', $2, NULL),
         ($4, 'Ekip B', 'EKIP', $2, NULL)`,
      [id.sirket, id.dept, id.ekipA, id.ekipB, id.mudur],
    );
    await q(
      `INSERT INTO unit_memberships (employee_id, unit_id, baslangic) VALUES
         ($1, $4, '2026-01-01'), ($2, $4, '2026-01-01'), ($3, $5, '2026-01-01')`,
      [id.e1, id.e2, id.e3, id.ekipA, id.ekipB],
    );

    auth = await createTestAuth();
    // Test günleri sabit (Kasım 2026): olay kabul süresi (14 gün) sınırlanmaz.
    app = await buildApp(db, { logger: false }, { userAuth: auth.userAuth, agentAuth: auth.agentAuth, agentEventMaxAgeMs: Number.POSITIVE_INFINITY });
    devices.d1 = await registerDevice(app, auth, "CRM-1");
    devices.d2 = await registerDevice(app, auth, "CRM-2", { platform: "windows" });
  });

  afterAll(async () => {
    await app?.close();
    await pool?.end();
  });

  it("ajan olayları günü kuyruğa yazar, iş kapanan günü hesaplar ve kaydeder", async () => {
    await send("d1", [
      { tip: "UNLOCK", cihaz_zamani: at("08:47") },
      ...heartbeats(at("08:47"), at("12:30")),
      { tip: "IDLE_START", cihaz_zamani: at("12:30") },
      { tip: "IDLE_END", cihaz_zamani: at("13:20") },
      ...heartbeats(at("13:20"), at("18:00")),
      { tip: "LOCK", cihaz_zamani: at("18:00") },
    ]);
    const queued = await pool.query(`SELECT is_gunu::text FROM recompute_queue WHERE employee_id = $1`, [id.e1]);
    expect(queued.rows).toEqual([{ is_gunu: GUN }]);

    const now = new Date(at("12:00", "2026-12-02"));
    const errors: unknown[] = [];
    const log = { error: (o: { err: unknown }) => errors.push(o.err) } as unknown as FastifyBaseLogger;
    const r = await runDailyCompute(db, now, log);
    expect(errors[0]).toBeUndefined();
    expect(r.calisti).toBe(true);
    expect(r.hatali).toBe(0);
    // 6 çalışan × kapanmış son 3 gün (29 Kasım – 1 Aralık) + 30 Kasım zaten kuyrukta.
    expect(r.hesaplanan).toBe(6 * 3);

    const { rows } = await pool.query(
      `SELECT gun_durumu, mesai_sn, mola_sn, net_calisma_sn, aciklanmamis_sn, tahmini_cikis, ofis
       FROM daily_summaries WHERE employee_id = $1 AND is_gunu = $2`,
      [id.e1, GUN],
    );
    expect(rows[0]).toEqual({
      gun_durumu: "NORMAL",
      mesai_sn: 9 * 3600 + 13 * 60,
      mola_sn: 50 * 60,
      net_calisma_sn: 9 * 3600 + 13 * 60 - 50 * 60,
      aciklanmamis_sn: 0,
      tahmini_cikis: false,
      ofis: "Merkez",
    });
    const entries = await pool.query(
      `SELECT kategori, unit_id FROM time_entries WHERE employee_id = $1 AND is_gunu = $2 ORDER BY baslangic`,
      [id.e1, GUN],
    );
    expect(entries.rows.map((e) => e.kategori)).toEqual(["GOREVSIZ", "MOLA", "GOREVSIZ"]);
    expect(entries.rows[0].unit_id).toBe(id.ekipA);

    const pazar = await pool.query(`SELECT gun_durumu, beklenen_sn FROM daily_summaries WHERE employee_id = $1 AND is_gunu = '2026-11-29'`, [id.e2]);
    expect(pazar.rows[0]).toEqual({ gun_durumu: "HAFTA_TATILI", beklenen_sn: 0 });

    const left = await pool.query(`SELECT count(*)::int AS n FROM recompute_queue WHERE is_gunu <= '2026-12-01'`);
    expect(left.rows[0].n).toBe(0);
  });

  it("geç gelen olay günü yeniden hesaplatır", async () => {
    await send("d1", [
      { tip: "UNLOCK", cihaz_zamani: at("19:00") },
      ...heartbeats(at("19:00"), at("20:00")),
      { tip: "LOCK", cihaz_zamani: at("20:00") },
    ]);
    const r = await runDailyCompute(db, new Date(at("12:05", "2026-12-02")));
    expect(r.hesaplanan).toBe(1);
    const { rows } = await pool.query(
      `SELECT cikis, aciklanmamis_sn FROM daily_summaries WHERE employee_id = $1 AND is_gunu = $2`,
      [id.e1, GUN],
    );
    expect(rows[0].cikis.toISOString()).toBe(at("20:00"));
    expect(rows[0].aciklanmamis_sn).toBe(3600);
  });

  it("aynı anda iki iş çalışırsa yalnızca biri işler", async () => {
    const lock = await pool.connect();
    await lock.query("SELECT pg_advisory_lock($1)", [0x47545453_01]);
    try {
      expect((await runDailyCompute(db, new Date())).calisti).toBe(false);
    } finally {
      await lock.query("SELECT pg_advisory_unlock($1)", [0x47545453_01]);
      lock.release();
    }
  });

  it("Benim günüm: kapanmış günün kayıtlı özetini ve zaman çizelgesini döner", async () => {
    const res = await get(`/me/day/${GUN}`, "CRM-1");
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.ozet).toMatchObject({ tarih: GUN, kesin: true, gun_durumu: "NORMAL", gelis: at("08:47"), cikis: at("20:00") });
    expect(body.zaman_cizelgesi.map((e: { kategori: string }) => e.kategori)).toEqual([
      "GOREVSIZ",
      "MOLA",
      "GOREVSIZ",
      "ACIKLANMAMIS",
      "GOREVSIZ",
    ]);
  });

  it("Benim günüm: haftalık toplamlar Pazartesi başlar", async () => {
    const res = await get(`/me/week?tarih=${GUN}`, "CRM-1");
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.hafta_baslangic).toBe(GUN);
    expect(body.gunler[0]).toMatchObject({ tarih: GUN, mola_sn: 3000 });
    expect(body.toplam.mola_sn).toBeGreaterThanOrEqual(3000);
  });

  it("Benim günüm: izin hak edişleri işe girişten bugüne oluşur, bakiye hareketlerden hesaplanır", async () => {
    await pool.query(`UPDATE employees SET ise_giris = '2019-03-15', dogum_tarihi = '1990-01-01' WHERE id = $1`, [id.e1]);
    await runDailyCompute(db, new Date(at("12:00", "2026-12-02")));
    await runDailyCompute(db, new Date(at("12:10", "2026-12-02"))); // ikinci tur yeni satır açmaz
    await pool.query(`INSERT INTO leave_balances (employee_id, hareket, gun, gerekce) VALUES ($1, 'KULLANIM', 3, 'Yıllık izin')`, [id.e1]);

    const body = (await get("/me/leave-balance", "CRM-1")).json();
    // 2020–2024: 5 × 14, 2025–2026: 2 × 20 (6. kıdem yılından itibaren) − 3 kullanım.
    expect(body.bakiye_gun).toBe(5 * 14 + 2 * 20 - 3);
    expect(body.hareketler.filter((h: { hareket: string }) => h.hareket === "HAK_EDIS")).toHaveLength(7);
    expect((await get("/me/leave-balance", "CRM-2")).json()).toEqual({ bakiye_gun: 0, hareketler: [] });
  });

  it("Benim günüm: verimi kim görüntüledi yalnızca kişinin kendisine görünür", async () => {
    await pool.query(
      `INSERT INTO access_log (goruntuleyen, hedef_employee, kapsam, gerekce) VALUES ($1, $2, 'ZAMAN_CIZELGESI', 'Düzeltme talebi incelemesi')`,
      [id.mudur, id.e1],
    );
    const kayitlar = (await get("/me/access-log", "CRM-1")).json().kayitlar;
    expect(kayitlar).toEqual([
      expect.objectContaining({ kapsam: "ZAMAN_CIZELGESI", gerekce: "Düzeltme talebi incelemesi", goruntuleyen: { employee_id: id.mudur, ad_soyad: null } }),
    ]);
    expect((await get("/me/access-log", "CRM-2")).json().kayitlar).toEqual([]);
  });

  it("token yoksa, kitlesi yanlışsa ya da çalışan bilinmiyorsa reddeder", async () => {
    expect((await app.inject({ method: "GET", url: `/api/v1/me/day/${GUN}` })).statusCode).toBe(401);
    const wrongAud = await auth.userToken("CRM-1", {}, { aud: "baska" });
    const bad = await app.inject({ method: "GET", url: `/api/v1/me/day/${GUN}`, headers: { authorization: `Bearer ${wrongAud}` } });
    expect(bad.statusCode).toBe(401);
    expect((await get(`/me/day/${GUN}`, "CRM-YOK")).statusCode).toBe(403);
    expect((await get(`/me/day/2099-01-01`, "CRM-1")).statusCode).toBe(400);
  });

  it("CRM kimlik doğrulaması yapılandırılmamışsa 503 döner", async () => {
    const bare = await buildApp(db, { logger: false });
    const res = await bare.inject({ method: "GET", url: `/api/v1/me/day/${GUN}`, headers: { authorization: "Bearer x" } });
    expect(res.statusCode).toBe(503);
    await bare.close();
  });

  it("05:00'i az aşan gece çalışması önceki güne yazılır; geç gelen olaylar ertesi günün eski kaydıyla çakışmaz", async () => {
    const D = "2026-11-26"; // Perşembe
    const E = "2026-11-27";
    const ozet = async (gun: string) =>
      (await pool.query(`SELECT gelis, cikis FROM daily_summaries WHERE employee_id = $1 AND is_gunu = $2`, [id.e2, gun])).rows[0];
    const kuyruk = async () =>
      (await pool.query(`SELECT is_gunu::text FROM recompute_queue WHERE employee_id = $1 AND is_gunu BETWEEN $2 AND $3 ORDER BY 1`, [id.e2, D, E])).rows.map(
        (r) => r.is_gunu,
      );

    // Önce yalnızca 05:00–05:20 ve gündüz olayları gelir: 05:00 ertesi günün gelişi gibi görünür.
    await send("d2", [
      { tip: "UNLOCK", cihaz_zamani: at("05:00", E) },
      ...heartbeats(at("05:00", E), at("05:20", E)),
      { tip: "LOCK", cihaz_zamani: at("05:20", E) },
      { tip: "UNLOCK", cihaz_zamani: at("09:00", E) },
      ...heartbeats(at("09:00", E), at("17:00", E)),
      { tip: "LOCK", cihaz_zamani: at("17:00", E) },
    ]);
    // Sınıra yakın olay önceki günü de kuyruğa yazar.
    expect(await kuyruk()).toEqual([D, E]);
    expect((await runDailyCompute(db, new Date(at("12:00", "2026-11-28")))).hatali).toBe(0);
    expect((await ozet(E)).gelis.toISOString()).toBe(at("05:00", E));

    // Gece 22:00'den beri süren çalışmanın olayları geç gelir (çevrimdışı ajan).
    await send("d2", [{ tip: "UNLOCK", cihaz_zamani: at("22:00", D) }, ...heartbeats(at("22:00", D), at("05:00", E))]);
    expect(await kuyruk()).toEqual([D, E]);
    const errors: unknown[] = [];
    const log = { error: (o: { err: unknown }) => errors.push(o.err), info: () => {}, warn: () => {} } as unknown as FastifyBaseLogger;
    await runDailyCompute(db, new Date(at("12:10", "2026-11-28")), log);
    await runDailyCompute(db, new Date(at("12:20", "2026-11-28")), log);
    expect(errors).toEqual([]);
    expect((await ozet(D)).cikis.toISOString()).toBe(at("05:20", E));
    expect((await ozet(E)).gelis.toISOString()).toBe(at("09:00", E));
    const { rows } = await pool.query(
      `SELECT is_gunu::text AS gun, min(baslangic) AS ilk, max(bitis) AS son FROM time_entries
       WHERE employee_id = $1 AND is_gunu IN ($2, $3) GROUP BY 1 ORDER BY 1`,
      [id.e2, D, E],
    );
    expect(rows.map((r) => [r.gun, r.ilk.toISOString(), r.son.toISOString()])).toEqual([
      [D, at("22:00", D), at("05:20", E)],
      [E, at("09:00", E), at("17:00", E)],
    ]);
  });

  it("hesaplanamayan gün kuyruğu tıkamaz: katlanan beklemeyle yeniden denenir, 10 denemeden sonra atlanır", async () => {
    const BOZUK = "2026-11-20";
    const mesajlar: string[] = [];
    const log = { error: (_o: unknown, m: string) => mesajlar.push(m), info: () => {}, warn: () => {} } as unknown as FastifyBaseLogger;
    const run = () => runDailyCompute(db, new Date(at("12:30", "2026-12-02")), log);
    const satir = async () =>
      (
        await pool.query(
          `SELECT deneme, son_hata, sonraki_deneme > clock_timestamp() AS bekliyor FROM recompute_queue WHERE employee_id = $1 AND is_gunu = $2`,
          [id.e3, BOZUK],
        )
      ).rows[0];
    const zamaniGeldi = () =>
      pool.query(`UPDATE recompute_queue SET sonraki_deneme = clock_timestamp() WHERE employee_id = $1 AND is_gunu = $2`, [id.e3, BOZUK]);
    await pool.query(`
      CREATE FUNCTION test_ozet_hatasi() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.employee_id = '${id.e3}' AND NEW.is_gunu = '${BOZUK}' THEN RAISE EXCEPTION 'deneme hatası'; END IF;
        RETURN NEW;
      END $$`);
    await pool.query(`CREATE TRIGGER test_ozet_hatasi BEFORE INSERT OR UPDATE ON daily_summaries FOR EACH ROW EXECUTE FUNCTION test_ozet_hatasi()`);
    try {
      await pool.query(`INSERT INTO recompute_queue (employee_id, is_gunu) VALUES ($1, $2), ($1, '2026-11-19')`, [id.e3, BOZUK]);
      const r = await run();
      expect(r).toMatchObject({ hesaplanan: 1, hatali: 1 });
      expect(await satir()).toEqual({ deneme: 1, son_hata: "deneme hatası", bekliyor: true });
      // Bekleme dolmadan yeniden denenmez.
      expect((await run()).hatali).toBe(0);
      for (let i = 2; i <= 10; i++) {
        await zamaniGeldi();
        expect((await run()).hatali).toBe(1);
      }
      expect((await satir()).deneme).toBe(10);
      expect(mesajlar).toContain("gün 10 denemede hesaplanamadı; yeni girdi gelene kadar atlanıyor");
      await zamaniGeldi();
      expect((await run()).hatali).toBe(0);
      // Yeni girdi (gün yeniden kuyruğa yazılır) sayacı sıfırlar.
      await enqueueDays(db, id.e3, [new Date(at("12:00", BOZUK))]);
      expect(await satir()).toEqual({ deneme: 0, son_hata: null, bekliyor: false });
    } finally {
      await pool.query(`DROP TRIGGER test_ozet_hatasi ON daily_summaries`);
      await pool.query(`DROP FUNCTION test_ozet_hatasi()`);
      await pool.query(`DELETE FROM recompute_queue WHERE employee_id = $1 AND is_gunu = $2`, [id.e3, BOZUK]);
    }
  });

  it("bir hazırlık adımı hata verirse iş sürer, gün yine hesaplanır", async () => {
    const hatalar: unknown[] = [];
    const log = { error: (o: unknown) => hatalar.push(o), info: () => {}, warn: () => {} } as unknown as FastifyBaseLogger;
    await pool.query(`ALTER TABLE ekyp_hook_events RENAME TO ekyp_hook_events_gizli`);
    try {
      await pool.query(`INSERT INTO recompute_queue (employee_id, is_gunu) VALUES ($1, '2026-11-18')`, [id.e3]);
      const r = await runDailyCompute(db, new Date(at("12:40", "2026-12-02")), log);
      expect(r).toMatchObject({ calisti: true, hesaplanan: 1, hatali: 0 });
      expect(hatalar).toEqual([expect.objectContaining({ adim: "ekyp_temizligi" })]);
    } finally {
      await pool.query(`ALTER TABLE ekyp_hook_events_gizli RENAME TO ekyp_hook_events`);
    }
  });

  describe("Canlı durum", () => {
    const ago = (m: number) => new Date(Date.now() - m * 60_000).toISOString();

    beforeAll(async () => {
      await send("d1", [{ tip: "UNLOCK", cihaz_zamani: ago(20) }, ...heartbeats(ago(20), ago(0))]);
      await send("d2", [
        { tip: "UNLOCK", cihaz_zamani: ago(40) },
        ...heartbeats(ago(40), ago(10)),
        { tip: "LOCK", cihaz_zamani: ago(10) },
      ]);
    });

    const durumlar = async (sub: string, extra: Record<string, unknown> = {}, query = "") => {
      const res = await get(`/presence/live${query}`, sub, extra);
      expect(res.statusCode).toBe(200);
      const body = res.json() as { kisiler: { crm_personel_id: string; durum: string; gelis: string | null }[] };
      return Object.fromEntries(body.kisiler.map((k) => [k.crm_personel_id, k.durum]));
    };

    it("aktif, uzakta ve çevrimdışı durumlarını ayırır; süre döndürmez", async () => {
      const res = await get("/presence/live", "CRM-1");
      const kisi = res.json().kisiler.find((k: { crm_personel_id: string }) => k.crm_personel_id === "CRM-1");
      expect(Object.keys(kisi).sort()).toEqual(["ad_soyad", "crm_personel_id", "durum", "employee_id", "gelis", "ofis_id"]);
      expect(await durumlar("CRM-1")).toEqual({ "CRM-1": "AKTIF", "CRM-2": "UZAKTA" });
    });

    it("görünürlük hiyerarşiden hesaplanır", async () => {
      expect(Object.keys(await durumlar("CRM-3"))).toEqual(["CRM-3"]);
      expect(Object.keys(await durumlar("CRM-M")).sort()).toEqual(["CRM-1", "CRM-2", "CRM-3", "CRM-M"]);
      expect(Object.keys(await durumlar("CRM-OM")).sort()).toEqual(["CRM-1", "CRM-2", "CRM-M", "CRM-OM"]);
      expect(Object.keys(await durumlar("CRM-IK", { roller: ["IK"] }))).toHaveLength(6);
      // Rol iddiası token'dan gelir; yöneticilik token'la verilemez.
      expect(Object.keys(await durumlar("CRM-3", { roller: ["YONETICI"] }))).toEqual(["CRM-3"]);
    });

    it("onaylı mesai düzeltmesi gelişin yerine geçer; yöneticiye ve İK'ya aynı görünür", async () => {
      const gelis = async (sub: string, extra: Record<string, unknown> = {}) =>
        ((await get("/presence/live", sub, extra)).json().kisiler as { crm_personel_id: string; gelis: string | null }[]).find(
          (k) => k.crm_personel_id === "CRM-1",
        )!.gelis;
      const hesaplanan = await gelis("CRM-M");
      expect(new Date(hesaplanan!).getTime()).toBeCloseTo(Date.parse(ago(20)), -4);
      const gun = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Istanbul" }).format(new Date(Date.now() - 5 * 3_600_000));
      const duzeltme = (yeni: string, karar: string) =>
        pool.query(
          `INSERT INTO corrections (id, employee_id, is_gunu, talep_eden, onaylayan, eski_deger, yeni_deger, gerekce, durum, karar_zamani, tur)
           VALUES ($1, $2, $3, $2, $4, '{}', $5, 'Kart okuyucu', 'ONAYLANDI', $6, 'MESAI')`,
          [randomUUID(), id.e1, gun, id.mudur, JSON.stringify({ tur: "MESAI", gelis: yeni, cikis: null }), karar],
        );
      // En son karar geçerlidir.
      const yeni = ago(45);
      await duzeltme(ago(50), ago(5));
      await duzeltme(yeni, ago(2));
      expect(await gelis("CRM-M")).toBe(yeni);
      expect(await gelis("CRM-IK", { roller: ["IK"] })).toBe(await gelis("CRM-M"));
      expect(await gelis("CRM-1")).toBe(await gelis("CRM-M"));
      await pool.query(`DELETE FROM corrections WHERE employee_id = $1`, [id.e1]);
      expect(await gelis("CRM-M")).toBe(hesaplanan);
    });

    it("ofis filtresi uygulanır", async () => {
      expect(Object.keys(await durumlar("CRM-M", {}, "?ofis=2"))).toEqual(["CRM-3"]);
    });

    it("vekil, vekalet süresince veren yöneticinin birimlerini görür", async () => {
      await pool.query(
        `INSERT INTO delegations (id, veren_id, vekil_id, baslangic, bitis) VALUES ($1, $2, $3, now() - interval '1 hour', now() + interval '1 day')`,
        [randomUUID(), id.mudur, id.e3],
      );
      // Veren yöneticinin kendisi birim üyesi olmadığı için listede yoktur.
      expect(Object.keys(await durumlar("CRM-3")).sort()).toEqual(["CRM-1", "CRM-2", "CRM-3"]);
    });
  });
});
