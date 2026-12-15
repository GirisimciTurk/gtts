/**
 * EKYP toplantı webhook'u (/hooks/ekyp) ve ajanın EKYP toplantıları ekranı: imza, tekilleştirme, eski
 * değişiklik, e-postayla eşleme, değişiklik ve iptal, kapanmış günün çizelgesi, seri etiketi.
 * TEST_DATABASE_URL tanımlı değilse atlanır; veritabanı sıfırlanır.
 */
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { CompanyPool, createDb } from "../src/db/client.js";
import { migrate } from "../src/db/migrate.js";
import { addDays, businessDayOf, zonedToUtc } from "../src/compute/tz.js";
import { ekypSignature } from "../src/routes/ekyp.js";
import { createTestAuth, registerDevice, type RegisteredDevice } from "./helpers/auth.js";

const url = process.env.TEST_DATABASE_URL;
const TZ = "Europe/Istanbul";
const SECRET = "ekyp-paylasilan-anahtar-0123456789abcdef";

describe.skipIf(!url)("EKYP webhook'u", () => {
  let pool: pg.Pool;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let ali: RegisteredDevice;
  let ayse: RegisteredDevice;
  const id = { ali: randomUUID(), ayse: randomUUID(), mehmet: randomUUID() };
  const birim = randomUUID();
  const proje = randomUUID();
  const baskaProje = randomUUID();
  const bugun = businessDayOf(new Date(), TZ);
  const yarin = addDays(bugun, 1);
  const at = (tarih: string, hhmm: string) => zonedToUtc(tarih, hhmm, TZ).toISOString();

  type Toplanti = { id: string; seri_id?: string; baslangic: string; bitis: string; duzenleyen?: string | null; katilimci_sayisi?: number; katilimcilar: { eposta: string; yanit?: string }[]; baslik?: string };
  const olay = (toplanti: Toplanti, tur = "OLUSTURULDU", degisiklik_zamani = new Date().toISOString()) => ({ olay_id: randomUUID(), tur, degisiklik_zamani, toplanti });
  const hook = (body: object, opts: { zaman?: number; imza?: string | null } = {}) => {
    const govde = JSON.stringify(body);
    const ts = String(opts.zaman ?? Math.floor(Date.now() / 1000));
    const headers: Record<string, string> = { "content-type": "application/json", "x-ekyp-timestamp": ts };
    if (opts.imza !== null) headers["x-ekyp-signature"] = opts.imza ?? ekypSignature(SECRET, ts, govde);
    return app.inject({ method: "POST", url: "/api/v1/hooks/ekyp", headers, payload: govde });
  };
  const call = (d: RegisteredDevice, method: "GET" | "PUT", path: string, payload?: object) =>
    app.inject({ method, url: `/api/v1${path}`, headers: d.headers, ...(payload ? { payload } : {}) });
  const takvim = async (harici: string) =>
    (await pool.query(`SELECT employee_id, baslangic, bitis, katilimci_sayisi, yanit, proje_id FROM calendar_events WHERE kaynak = 'ekyp' AND harici_id = $1 ORDER BY employee_id`, [harici])).rows;
  const kuyrukta = async (kim: string, gun: string) =>
    (await pool.query(`SELECT 1 FROM recompute_queue WHERE employee_id = $1 AND is_gunu = $2`, [kim, gun])).rowCount;

  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: url });
    await admin.connect();
    await admin.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await admin.end();
    await migrate(url!, () => {});
    pool = new CompanyPool({ connectionString: url });
    await pool.query(`INSERT INTO offices (id, ad) VALUES (1, 'Merkez')`);
    await pool.query(
      `INSERT INTO employees (id, crm_personel_id, office_id, mesai_baslangic, mesai_bitis, ad_soyad, eposta) VALUES
         ($1, 'CRM-1', 1, '09:00', '18:00', 'Ali Kaya', 'ali@sirket.test'), ($2, 'CRM-2', 1, '09:00', '18:00', 'Ayşe Demir', 'Ayse@Sirket.test'),
         ($3, 'CRM-3', 1, '09:00', '18:00', 'Mehmet Yılmaz', 'mehmet@sirket.test')`,
      [id.ali, id.ayse, id.mehmet],
    );
    await pool.query(`INSERT INTO org_units (id, crm_birim_id, ad, tur) VALUES ($1, 'B-1', 'Ekip', 'EKIP')`, [birim]);
    await pool.query(`INSERT INTO unit_memberships (employee_id, unit_id, baslangic) VALUES ($1, $2, '2026-01-01')`, [id.ali, birim]);
    const diger = randomUUID();
    await pool.query(`INSERT INTO org_units (id, crm_birim_id, ad, tur) VALUES ($1, 'B-2', 'Başka', 'EKIP')`, [diger]);
    await pool.query(`INSERT INTO projects (id, unit_id, ad) VALUES ($1, $2, 'Teklif'), ($3, $4, 'Başka proje')`, [proje, birim, baskaProje, diger]);
    const auth = await createTestAuth();
    app = await buildApp(createDb(pool), { logger: false }, { userAuth: auth.userAuth, agentAuth: auth.agentAuth, ekypHookSecret: SECRET });
    ali = await registerDevice(app, auth, "CRM-1");
    ayse = await registerDevice(app, auth, "CRM-2");
  });

  afterAll(async () => {
    await app?.close();
    await pool?.end();
  });

  const m1: Toplanti = {
    id: "EKYP-1",
    baslangic: "",
    bitis: "",
    duzenleyen: "ALI@sirket.test",
    baslik: "Gizli başlık",
    katilimcilar: [{ eposta: "ayse@sirket.test", yanit: "KATILIYOR" }, { eposta: "mehmet@sirket.test", yanit: "KATILMIYOR" }, { eposta: "misafir@disari.test" }],
  };

  it("imzasız, yanlış imzalı ya da eski zamanlı istek reddedilir; anahtar yoksa 503", async () => {
    Object.assign(m1, { baslangic: at(yarin, "10:00"), bitis: at(yarin, "11:00") });
    expect((await hook(olay(m1), { imza: null })).statusCode).toBe(401);
    expect((await hook(olay(m1), { imza: "sha256=" + "0".repeat(64) })).statusCode).toBe(401);
    expect((await hook(olay(m1), { zaman: Math.floor(Date.now() / 1000) - 600 })).statusCode).toBe(401);
    expect(await takvim("EKYP-1")).toEqual([]);

    const auth = await createTestAuth();
    const anahtarsiz = await buildApp(createDb(pool), { logger: false }, { userAuth: auth.userAuth });
    const res = await anahtarsiz.inject({ method: "POST", url: "/api/v1/hooks/ekyp", headers: { "content-type": "application/json" }, payload: "{}" });
    expect(res.statusCode).toBe(503);
    await anahtarsiz.close();
  });

  it("toplantı düzenleyene ve reddetmeyen katılımcılara e-postayla eşlenir; başlık alınmaz", async () => {
    const res = await hook(olay(m1));
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ durum: "ISLENDI", eslesen: 2, eslesmeyen: 1 });
    const rows = await takvim("EKYP-1");
    expect(rows.map((r) => r.employee_id).sort()).toEqual([id.ali, id.ayse].sort());
    expect(rows[0]).toMatchObject({ katilimci_sayisi: 3, bitis: new Date(m1.bitis) });
    expect(rows.find((r) => r.employee_id === id.ali)!.yanit).toBe("DUZENLEYEN");
    expect(await kuyrukta(id.ayse, yarin)).toBe(1);
    expect(JSON.stringify((await pool.query(`SELECT * FROM ekyp_meetings`)).rows)).not.toContain("Gizli");
  });

  it("aynı olay bir kez işlenir; eski değişiklik yenisinin üzerine yazılmaz", async () => {
    const o = olay({ ...m1, baslangic: at(yarin, "12:00"), bitis: at(yarin, "13:00") }, "DEGISTI", new Date(Date.now() - 3600_000).toISOString());
    expect((await hook(o)).json().durum).toBe("ESKI");
    expect((await hook(o)).json().durum).toBe("YINELENEN");
    expect((await takvim("EKYP-1"))[0].baslangic).toEqual(new Date(m1.baslangic));
  });

  it("değişiklik: saat güncellenir, katılımdan çekilen kişinin kaydı silinir", async () => {
    const res = await hook(olay({ ...m1, baslangic: at(yarin, "14:00"), bitis: at(yarin, "15:30"), katilimcilar: [{ eposta: "ayse@sirket.test", yanit: "KATILMIYOR" }] }, "DEGISTI"));
    expect(res.json()).toEqual({ durum: "ISLENDI", eslesen: 1, eslesmeyen: 0 });
    const rows = await takvim("EKYP-1");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ employee_id: id.ali, baslangic: new Date(at(yarin, "14:00")), katilimci_sayisi: 1 });
  });

  it("geçmiş toplantının iptali: kapanmış günün çizelgesi kayda bağlı olsa da silinir ve gün yeniden hesaplanır", async () => {
    const dun = addDays(bugun, -3);
    const m: Toplanti = { id: "EKYP-ESKI", baslangic: at(dun, "10:00"), bitis: at(dun, "11:00"), duzenleyen: "ali@sirket.test", katilimcilar: [] };
    expect((await hook(olay(m))).json().eslesen).toBe(1);
    const [ev] = (await pool.query(`SELECT id FROM calendar_events WHERE harici_id = 'EKYP-ESKI'`)).rows;
    await pool.query(`DELETE FROM recompute_queue`);
    await pool.query(
      `INSERT INTO time_entries (employee_id, is_gunu, baslangic, bitis, kategori, calendar_event_id) VALUES ($1, $2, $3, $4, 'TOPLANTI', $5)`,
      [id.ali, dun, m.baslangic, m.bitis, ev.id],
    );
    const res = await hook(olay(m, "IPTAL"));
    expect(res.json()).toEqual({ durum: "ISLENDI", eslesen: 0, eslesmeyen: 0 });
    expect(await takvim("EKYP-ESKI")).toEqual([]);
    expect((await pool.query(`SELECT calendar_event_id FROM time_entries WHERE employee_id = $1`, [id.ali])).rows).toEqual([{ calendar_event_id: null }]);
    expect(await kuyrukta(id.ali, dun)).toBe(1);
  });

  it("şirket dışı düzenleyen gönderilmeyebilir; toplam katılımcı sayısı EKYP'den gelir", async () => {
    const res = await hook(olay({ id: "DIS", baslangic: at(yarin, "16:00"), bitis: at(yarin, "16:30"), duzenleyen: null, katilimci_sayisi: 7, katilimcilar: [{ eposta: "ali@sirket.test" }] }));
    expect(res.json()).toEqual({ durum: "ISLENDI", eslesen: 1, eslesmeyen: 0 });
    expect(await takvim("DIS")).toEqual([expect.objectContaining({ employee_id: id.ali, katilimci_sayisi: 7, yanit: "BEKLIYOR" })]);
    await hook(olay({ id: "DIS", baslangic: at(yarin, "16:00"), bitis: at(yarin, "16:30"), katilimcilar: [] }, "IPTAL"));
  });

  it("24 saatten uzun ya da ters aralıklı toplantı reddedilir", async () => {
    expect((await hook(olay({ ...m1, id: "UZUN", baslangic: at(yarin, "09:00"), bitis: at(addDays(yarin, 2), "09:00") }))).statusCode).toBe(400);
    expect((await hook(olay({ ...m1, id: "TERS", baslangic: at(yarin, "11:00"), bitis: at(yarin, "10:00") }))).statusCode).toBe(400);
  });

  describe("seri etiketi", () => {
    const seri = (n: number, gun: string): Toplanti => ({
      id: `SERI-${n}`, seri_id: "HAFTALIK", baslangic: at(gun, "09:30"), bitis: at(gun, "10:00"), duzenleyen: "ali@sirket.test", katilimcilar: [],
    });
    const evId = async (harici: string) => (await pool.query(`SELECT id FROM calendar_events WHERE harici_id = $1`, [harici])).rows[0].id as string;

    it("etiket sonraki toplantılara aktarılır; ekibin listesi dışındaki proje ve başkasının toplantısı reddedilir", async () => {
      await hook(olay(seri(1, yarin)));
      const ilk = await evId("SERI-1");
      expect((await call(ali, "PUT", `/agent/meetings/ekyp/${ilk}/label`, { proje_id: baskaProje, crm_musteri_id: null })).statusCode).toBe(400);
      expect((await call(ayse, "PUT", `/agent/meetings/ekyp/${ilk}/label`, { proje_id: null, crm_musteri_id: "M-1" })).statusCode).toBe(404);
      const res = await call(ali, "PUT", `/agent/meetings/ekyp/${ilk}/label`, { proje_id: proje, crm_musteri_id: "M-1" });
      expect(res.json()).toEqual({ guncellenen: 1 });

      // Yeni gelen toplantı serideki son etiketi alır.
      await hook(olay(seri(2, addDays(yarin, 7))));
      await hook(olay(seri(3, addDays(yarin, 14))));
      expect((await takvim("SERI-3"))[0].proje_id).toBe(proje);

      // İkinci toplantının etiketi değişince yalnızca o ve sonrakiler değişir.
      const ikinci = await evId("SERI-2");
      expect((await call(ali, "PUT", `/agent/meetings/ekyp/${ikinci}/label`, { proje_id: null, crm_musteri_id: null })).json()).toEqual({ guncellenen: 2 });
      expect((await takvim("SERI-1"))[0].proje_id).toBe(proje);
      expect((await takvim("SERI-3"))[0].proje_id).toBeNull();
    });

    it("ajan EKYP toplantılarını ve seçilebilen projeleri listeler", async () => {
      const res = await call(ali, "GET", "/agent/meetings/ekyp");
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.projeler).toEqual([{ id: proje, ad: "Teklif" }]);
      const s1 = body.toplantilar.find((t: { baslangic: string }) => t.baslangic === new Date(at(yarin, "09:30")).toISOString());
      expect(s1).toMatchObject({ seri: true, proje: { id: proje, ad: "Teklif" }, crm_musteri_id: "M-1", katilimci_sayisi: 1 });
      // Varsayılan aralık sonraki 30 gün: üç seri toplantısı ve EKYP-1.
      expect(body.toplantilar).toHaveLength(4);
      expect((await call(ayse, "GET", "/agent/meetings/ekyp")).json().toplantilar).toEqual([]);
    });
  });
});
