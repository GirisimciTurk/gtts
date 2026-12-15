/**
 * CRM senkronizasyonu (/sync/employees). TEST_DATABASE_URL tanımlı değilse atlanır; veritabanı sıfırlanır.
 */
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { CompanyPool, createDb } from "../src/db/client.js";
import { migrate } from "../src/db/migrate.js";
import { createTestAuth, type TestAuth } from "./helpers/auth.js";
import { runDailyCompute } from "../src/jobs/daily-compute.js";

const url = process.env.TEST_DATABASE_URL;

const kisi = (crm: string, ekip: string | null, extra: Record<string, unknown> = {}) => ({
  crm_personel_id: crm,
  ad_soyad: `Kişi ${crm}`,
  eposta: `${crm.toLowerCase()}@sirket.test`,
  ofis_kodu: "IST",
  ulke: "TR",
  saat_dilimi: "Europe/Istanbul",
  mesai_baslangic: "09:00",
  mesai_bitis: "18:00",
  calisma_gunleri: [1, 2, 3, 4, 5],
  ise_giris: "2024-03-01",
  dogum_tarihi: null,
  ayrilis: null,
  aktif: true,
  ekip: ekip ? { crm_birim_id: ekip, baslangic: "2026-01-01" } : null,
  ...extra,
});

const birimler = [
  { crm_birim_id: "B-EKIP-A", ad: "Ekip A", tur: "EKIP", ust_birim_id: "B-YAZILIM", yonetici_crm_personel_id: "P-LIDER" },
  { crm_birim_id: "B-YAZILIM", ad: "Yazılım", tur: "DEPARTMAN", ust_birim_id: "B-SIRKET", yonetici_crm_personel_id: "P-MUDUR" },
  { crm_birim_id: "B-SIRKET", ad: "Şirket", tur: "SIRKET", ust_birim_id: null, yonetici_crm_personel_id: null },
];

describe.skipIf(!url)("POST /sync/employees", () => {
  let pool: pg.Pool;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let auth: TestAuth;

  const sync = async (body: object, token?: string) =>
    app.inject({
      method: "POST",
      url: "/api/v1/sync/employees",
      headers: { authorization: `Bearer ${token ?? (await auth.serviceToken())}` },
      payload: body,
    });

  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: url });
    await admin.connect();
    await admin.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await admin.end();
    await migrate(url!, () => {});
    pool = new CompanyPool({ connectionString: url });
    await pool.query(`INSERT INTO offices (id, ad, kod) VALUES (1, 'İstanbul', 'IST'), (2, 'Boston', 'YURTDISI')`);
    auth = await createTestAuth();
    app = await buildApp(createDb(pool), { logger: false }, { userAuth: auth.userAuth });
  });

  afterAll(async () => {
    await app?.close();
    await pool?.end();
  });

  it("ilk yüklemede birimleri, personeli, ekip üyeliklerini ve yöneticileri sıradan bağımsız yazar", async () => {
    const res = await sync({
      birimler,
      personel: [
        kisi("P-ALI", "B-EKIP-A"),
        kisi("P-LIDER", "B-EKIP-A"),
        kisi("P-MUDUR", "B-YAZILIM"),
        kisi("P-BOSTON", "B-EKIP-A", { ofis_kodu: "YURTDISI", ulke: "US", saat_dilimi: "America/New_York", mesai_baslangic: null, mesai_bitis: null }),
      ],
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ birimler: { eklenen: 3, guncellenen: 0 }, personel: { eklenen: 4, guncellenen: 0 }, vekaletler: { eklenen: 0, guncellenen: 0, iptal_edilen: 0 }, hatalar: [] });

    const { rows: units } = await pool.query(`
      SELECT u.crm_birim_id, p.crm_birim_id AS ust, e.crm_personel_id AS yonetici
      FROM org_units u LEFT JOIN org_units p ON p.id = u.ust_birim_id LEFT JOIN employees e ON e.id = u.yonetici_id
      ORDER BY u.crm_birim_id`);
    expect(units).toEqual([
      { crm_birim_id: "B-EKIP-A", ust: "B-YAZILIM", yonetici: "P-LIDER" },
      { crm_birim_id: "B-SIRKET", ust: null, yonetici: null },
      { crm_birim_id: "B-YAZILIM", ust: "B-SIRKET", yonetici: "P-MUDUR" },
    ]);
    const { rows: [boston] } = await pool.query(
      `SELECT office_id, ulke, saat_dilimi, mesai_baslangic, eposta FROM employees WHERE crm_personel_id = 'P-BOSTON'`,
    );
    expect(boston).toEqual({ office_id: 2, ulke: "US", saat_dilimi: "America/New_York", mesai_baslangic: null, eposta: "p-boston@sirket.test" });
  });

  it("aynı gönderim tekrar edilince günceller, üyelik çoğaltmaz", async () => {
    const res = await sync({ birimler, personel: [kisi("P-ALI", "B-EKIP-A", { ad_soyad: "Ali Kaya" })] });
    expect(res.json()).toEqual({ birimler: { eklenen: 0, guncellenen: 3 }, personel: { eklenen: 0, guncellenen: 1 }, vekaletler: { eklenen: 0, guncellenen: 0, iptal_edilen: 0 }, hatalar: [] });
    const { rows } = await pool.query(
      `SELECT count(*)::int AS n FROM unit_memberships m JOIN employees e ON e.id = m.employee_id WHERE e.crm_personel_id = 'P-ALI'`,
    );
    expect(rows[0].n).toBe(1);
  });

  it("ekip değişince önceki üyelik yeni başlangıçta kapanır; geriye dönük değişiklik reddedilir", async () => {
    const res = await sync({
      birimler: [{ crm_birim_id: "B-EKIP-B", ad: "Ekip B", tur: "EKIP", ust_birim_id: "B-YAZILIM", yonetici_crm_personel_id: null }],
      personel: [
        { ...kisi("P-ALI", null), ekip: { crm_birim_id: "B-EKIP-B", baslangic: "2026-06-01" } },
        { ...kisi("P-LIDER", null), ekip: { crm_birim_id: "B-EKIP-B", baslangic: "2025-12-01" } },
      ],
    });
    expect(res.json().hatalar).toEqual([
      { kayit: "personel:P-LIDER", hata: "yeni ekip başlangıcı (2025-12-01) önceki ekip başlangıcından (2026-01-01) sonra olmalı" },
    ]);
    const { rows } = await pool.query(`
      SELECT u.crm_birim_id, m.baslangic::text, m.bitis::text FROM unit_memberships m
      JOIN employees e ON e.id = m.employee_id JOIN org_units u ON u.id = m.unit_id
      WHERE e.crm_personel_id = 'P-ALI' ORDER BY m.baslangic`);
    expect(rows).toEqual([
      { crm_birim_id: "B-EKIP-A", baslangic: "2026-01-01", bitis: "2026-06-01" },
      { crm_birim_id: "B-EKIP-B", baslangic: "2026-06-01", bitis: null },
    ]);
    // Reddedilen kaydın kartı da yazılmamıştır (savepoint geri alındı).
    const lider = await pool.query(`SELECT count(*)::int AS n FROM unit_memberships m JOIN employees e ON e.id = m.employee_id WHERE e.crm_personel_id = 'P-LIDER' AND m.bitis IS NULL`);
    expect(lider.rows[0].n).toBe(1);
  });

  it("hatalı kayıtlar yalnızca kendilerini düşürür", async () => {
    const res = await sync({
      birimler: [
        { crm_birim_id: "B-YAZILIM", ad: "Yazılım", tur: "DEPARTMAN", ust_birim_id: "B-EKIP-A", yonetici_crm_personel_id: "P-MUDUR" },
        { crm_birim_id: "B-YETIM", ad: "Yetim", tur: "EKIP", ust_birim_id: "B-YOK", yonetici_crm_personel_id: null },
      ],
      personel: [
        kisi("P-TZ", "B-EKIP-A", { saat_dilimi: "Mars/Olympus" }),
        kisi("P-OFIS", "B-EKIP-A", { ofis_kodu: "YOK" }),
        kisi("P-MESAI", "B-EKIP-A", { mesai_bitis: null }),
        kisi("P-SIRKET", "B-SIRKET"),
        kisi("P-IYI", "B-EKIP-A"),
      ],
    });
    const body = res.json();
    expect(body.hatalar.map((h: { kayit: string }) => h.kayit).sort()).toEqual([
      "birim:B-YAZILIM",
      "birim:B-YETIM",
      "personel:P-MESAI",
      "personel:P-OFIS",
      "personel:P-SIRKET",
      "personel:P-TZ",
    ]);
    expect(body.hatalar.find((h: { kayit: string }) => h.kayit === "birim:B-YAZILIM").hata).toBe("birim kendi alt biriminin altına bağlanamaz");
    expect(body.personel).toEqual({ eklenen: 1, guncellenen: 0 });
    // Döngü reddedildi: Yazılım hâlâ şirketin altında.
    const { rows } = await pool.query(`SELECT p.crm_birim_id FROM org_units u JOIN org_units p ON p.id = u.ust_birim_id WHERE u.crm_birim_id = 'B-YAZILIM'`);
    expect(rows[0].crm_birim_id).toBe("B-SIRKET");
  });

  it("ekip null gelince açık üyelik kapanır", async () => {
    await sync({ personel: [kisi("P-IYI", null)] });
    const { rows } = await pool.query(`SELECT count(*)::int AS n FROM unit_memberships m JOIN employees e ON e.id = m.employee_id WHERE e.crm_personel_id = 'P-IYI' AND m.bitis IS NULL`);
    expect(rows[0].n).toBe(0);
  });

  it("yalnızca servis hesabı çağırabilir; servis token'ı kişi verisi okuyamaz", async () => {
    expect((await sync({}, await auth.userToken("P-ALI"))).statusCode).toBe(401);
    expect((await sync({}, await auth.agentToken("P-ALI"))).statusCode).toBe(401);
    const noAuth = await app.inject({ method: "POST", url: "/api/v1/sync/employees", payload: {} });
    expect(noAuth.statusCode).toBe(401);
    // Servis token'ının sub'ı bir çalışanla eşleşse bile CRM ekranı uçları reddeder.
    await sync({ personel: [kisi("crm-sync", "B-EKIP-A")] });
    const me = await app.inject({ method: "GET", url: "/api/v1/me/week", headers: { authorization: `Bearer ${await auth.serviceToken()}` } });
    expect(me.statusCode).toBe(401);
  });

  it("giriş için personel listesi yalnızca servis hesabına", async () => {
    const r = await app.inject({ method: "GET", url: "/api/v1/sync/people", headers: { authorization: `Bearer ${await auth.serviceToken()}` } });
    expect(r.statusCode).toBe(200);
    const kisiler = r.json().kisiler as { crm_personel_id: string; eposta: string | null; aktif: boolean }[];
    expect(kisiler.length).toBeGreaterThan(0);
    expect(Object.keys(kisiler[0]!).sort()).toEqual(["ad_soyad", "aktif", "crm_personel_id", "eposta"]);
    const kisi = await app.inject({ method: "GET", url: "/api/v1/sync/people", headers: { authorization: `Bearer ${await auth.userToken(kisiler[0]!.crm_personel_id)}` } });
    expect(kisi.statusCode).toBe(401);
  });

  it("senkronize edilen hiyerarşi görünürlükte kullanılır", async () => {
    const token = await auth.userToken("P-MUDUR");
    const res = await app.inject({ method: "GET", url: "/api/v1/presence/live", headers: { authorization: `Bearer ${token}` } });
    const kisiler = res.json().kisiler.map((k: { crm_personel_id: string }) => k.crm_personel_id);
    expect(kisiler).toEqual(expect.arrayContaining(["P-ALI", "P-LIDER", "P-BOSTON", "P-MUDUR"]));
  });

  describe("vekaletler", () => {
    const simdi = Date.now();
    const vekalet = (extra: Record<string, unknown> = {}) => ({
      crm_vekalet_id: "V-1",
      veren_crm_personel_id: "P-LIDER",
      vekil_crm_personel_id: "P-ALI",
      baslangic: new Date(simdi - 3600_000).toISOString(),
      bitis: new Date(simdi + 86_400_000).toISOString(),
      gerekce: "Yıllık izin",
      ...extra,
    });
    const canliGorulen = async (crm: string) => {
      const res = await app.inject({ method: "GET", url: "/api/v1/presence/live", headers: { authorization: `Bearer ${await auth.userToken(crm)}` } });
      return res.json().kisiler.map((k: { crm_personel_id: string }) => k.crm_personel_id).sort();
    };
    const denetim = async () =>
      (await pool.query(`SELECT islem FROM audit_log WHERE islem LIKE 'VEKALET_%' ORDER BY id`)).rows.map((r) => r.islem);

    it("vekil, vekalet süresince verenin birimlerini görür; değişiklik denetime yazılır", async () => {
      // Önce: Ali yalnızca kendi ekibini görür (P-MUDUR Yazılım'da, ayrı birim).
      expect(await canliGorulen("P-ALI")).not.toContain("P-MUDUR");
      // P-MUDUR'dan vekalet: Yazılım departmanı (ve alt birimi Ekip A).
      const res = await sync({ vekaletler: [vekalet({ veren_crm_personel_id: "P-MUDUR" })] });
      expect(res.json().vekaletler).toEqual({ eklenen: 1, guncellenen: 0, iptal_edilen: 0 });
      expect(await canliGorulen("P-ALI")).toContain("P-MUDUR");
      // Aynı gönderim: değişiklik yok, denetime yazılmaz.
      expect((await sync({ vekaletler: [vekalet({ veren_crm_personel_id: "P-MUDUR" })] })).json().vekaletler).toEqual({ eklenen: 0, guncellenen: 0, iptal_edilen: 0 });
      expect(await denetim()).toEqual(["VEKALET_VER"]);
      const { rows: [a] } = await pool.query(`SELECT a.yapan = e.id AS veren_yapti, a.ayrinti->>'kaynak' AS kaynak FROM audit_log a JOIN employees e ON e.crm_personel_id = 'P-MUDUR' WHERE a.islem = 'VEKALET_VER'`);
      expect(a).toEqual({ veren_yapti: true, kaynak: "CRM" });
    });

    it("iptal edilen vekalet anında geçersizleşir, kayıt silinmez", async () => {
      const res = await sync({ vekaletler: [vekalet({ veren_crm_personel_id: "P-MUDUR", iptal: true })] });
      expect(res.json().vekaletler).toEqual({ eklenen: 0, guncellenen: 0, iptal_edilen: 1 });
      expect(await canliGorulen("P-ALI")).not.toContain("P-MUDUR");
      expect((await pool.query(`SELECT count(*)::int AS n FROM delegations WHERE crm_vekalet_id = 'V-1' AND iptal_zamani IS NOT NULL`)).rows[0].n).toBe(1);
      // Yeniden açılamaz; ikinci iptal sessizce geçer.
      const again = await sync({ vekaletler: [vekalet({ veren_crm_personel_id: "P-MUDUR" }), vekalet({ crm_vekalet_id: "V-YOK", iptal: true })] });
      expect(again.json().hatalar).toEqual([{ kayit: "vekalet:V-1", hata: expect.stringContaining("yeniden açılamaz") }]);
      expect(await denetim()).toEqual(["VEKALET_VER", "VEKALET_IPTAL"]);
    });

    it("geçersiz vekaletler reddedilir", async () => {
      const res = await sync({
        vekaletler: [
          vekalet({ crm_vekalet_id: "V-KENDI", vekil_crm_personel_id: "P-LIDER" }),
          vekalet({ crm_vekalet_id: "V-YONETICI-DEGIL", veren_crm_personel_id: "P-ALI", vekil_crm_personel_id: "P-LIDER" }),
          vekalet({ crm_vekalet_id: "V-KISI-YOK", vekil_crm_personel_id: "P-YOK" }),
          vekalet({ crm_vekalet_id: "V-TERS", bitis: new Date(Date.now() - 7200_000).toISOString() }),
        ],
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().hatalar.map((h: { kayit: string }) => h.kayit)).toEqual(["vekalet:V-KENDI", "vekalet:V-YONETICI-DEGIL", "vekalet:V-KISI-YOK", "vekalet:V-TERS"]);
      expect(res.json().vekaletler.eklenen).toBe(0);
    });

    it("süresi biten vekalet günlük işte bir kez denetim kaydına yazılır; uzatılırsa yeniden açılır", async () => {
      const baslangic = new Date(Date.now() - 2 * 86_400_000).toISOString();
      await sync({ vekaletler: [vekalet({ crm_vekalet_id: "V-2", baslangic, bitis: new Date(Date.now() - 86_400_000).toISOString() })] });
      await runDailyCompute(createDb(pool));
      await runDailyCompute(createDb(pool));
      expect((await denetim()).filter((i) => i === "VEKALET_SONA_ERDI")).toHaveLength(1);
      // Uzatma: vekalet yeniden geçerli, sona erme bayrağı sıfırlanır.
      await sync({ vekaletler: [vekalet({ crm_vekalet_id: "V-2", baslangic })] });
      expect((await pool.query(`SELECT sona_erme_kaydedildi FROM delegations WHERE crm_vekalet_id = 'V-2'`)).rows[0].sona_erme_kaydedildi).toBe(false);
      expect(await canliGorulen("P-ALI")).toEqual(expect.arrayContaining(["P-ALI", "P-LIDER"]));
    });
  });
});
