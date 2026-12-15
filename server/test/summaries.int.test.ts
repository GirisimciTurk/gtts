/**
 * Günlük özetler (/summaries) ve gerekçeli zaman çizelgesi (/employees/{id}/timeline/{tarih}):
 * yönetici zinciri bütün süreler, İK mesai toplamları, ekip arkadaşı ve ofis müdürü yalnızca geliş-çıkış;
 * raporlu gün kendisi ve İK dışında "izinli"; zaman çizelgesi gerekçe ister ve erişim kaydına yazılır.
 * TEST_DATABASE_URL tanımlı değilse atlanır; veritabanı sıfırlanır.
 */
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { CompanyPool, createDb } from "../src/db/client.js";
import { migrate } from "../src/db/migrate.js";
import { createTestAuth, type TestAuth } from "./helpers/auth.js";

const url = process.env.TEST_DATABASE_URL;
const G1 = "2026-11-24";
const G2 = "2026-11-25";

describe.skipIf(!url)("Günlük özetler ve zaman çizelgesi", () => {
  let pool: pg.Pool;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let auth: TestAuth;
  const kisiler = ["ali", "ayse", "lider", "can", "mudur", "ik", "ofis"] as const;
  type Kisi = (typeof kisiler)[number];
  const id = Object.fromEntries(kisiler.map((k) => [k, randomUUID()])) as Record<Kisi, string>;
  const birim = { dept: randomUUID(), a: randomUUID(), b: randomUUID(), dept2: randomUUID() };
  const gorev = randomUUID();

  const get = async (kim: Kisi, path: string, roller?: string[]) =>
    app.inject({ method: "GET", url: `/api/v1${path}`, headers: { authorization: `Bearer ${await auth.userToken(`P-${kim.toUpperCase()}`, roller ? { roller } : {})}` } });
  const summaries = async (kim: Kisi, query = `from=${G1}&to=${G2}`, roller?: string[]) => {
    const res = await get(kim, `/summaries?${query}`, roller);
    expect(res.statusCode).toBe(200);
    return res.json().ozetler as { calisan: { employee_id: string }; tarih: string; gorunum: string; gun_durumu: string; mesai_sn: number | null; aktif_sn: number | null; gelis: string | null }[];
  };
  const kim = (rows: { calisan: { employee_id: string }; tarih: string; gorunum: string }[]) =>
    rows.map((r) => `${Object.entries(id).find(([, v]) => v === r.calisan.employee_id)![0]}/${r.tarih}/${r.gorunum}`);

  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: url });
    await admin.connect();
    await admin.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await admin.end();
    await migrate(url!, () => {});
    pool = new CompanyPool({ connectionString: url });
    await pool.query(`INSERT INTO offices (id, ad) VALUES (1, 'Merkez')`);
    for (const k of kisiler) {
      await pool.query(`INSERT INTO employees (id, crm_personel_id, ad_soyad, office_id, mesai_baslangic, mesai_bitis) VALUES ($1, $2, $3, 1, '09:00', '18:00')`, [id[k], `P-${k.toUpperCase()}`, k]);
    }
    await pool.query(`UPDATE offices SET mudur_id = $1 WHERE id = 1`, [id.ofis]);
    await pool.query(
      `INSERT INTO org_units (id, crm_birim_id, ad, tur, ust_birim_id, yonetici_id) VALUES
         ($1, 'B-DEPT', 'Yazılım', 'DEPARTMAN', NULL, $5), ($2, 'B-A', 'Ekip A', 'EKIP', $1, $6),
         ($3, 'B-B', 'Ekip B', 'EKIP', $1, NULL), ($4, 'B-DEPT2', 'Satış', 'DEPARTMAN', NULL, NULL)`,
      [birim.dept, birim.a, birim.b, birim.dept2, id.mudur, id.lider],
    );
    const uyelik = [["ali", birim.a], ["ayse", birim.a], ["lider", birim.a], ["can", birim.b], ["mudur", birim.dept], ["ik", birim.dept2], ["ofis", birim.dept2]] as const;
    for (const [k, u] of uyelik) {
      await pool.query(`INSERT INTO unit_memberships (employee_id, unit_id, baslangic) VALUES ($1, $2, '2026-01-01')`, [id[k], u]);
    }
    const ozet = `INSERT INTO daily_summaries (employee_id, is_gunu, gun_durumu, gelis, cikis, tahmini_cikis, ofis, mesai_sn, net_calisma_sn, aktif_sn,
                    toplanti_sn, mola_sn, saha_sn, diger_sn, aciklanmamis_sn, gorev_orani, beklenen_sn, tatil_calismasi_sn)
                  VALUES ($1, $2, $3, $4, $5, false, 'Merkez', 32400, 28800, 21600, 3600, 3600, 0, 0, 600, 0.5, 28800, 0)`;
    await pool.query(ozet, [id.ayse, G1, "NORMAL", "2026-11-24T06:00Z", "2026-11-24T15:00Z"]);
    await pool.query(ozet, [id.ayse, G2, "RAPORLU", null, null]);
    await pool.query(ozet, [id.can, G1, "NORMAL", "2026-11-24T06:30Z", "2026-11-24T15:00Z"]);
    await pool.query(`INSERT INTO tasks (id, atanan_id, olusturan_id, baslik) VALUES ($1, $2, $2, 'Teklif')`, [gorev, id.ayse]);
    await pool.query(
      `INSERT INTO time_entries (employee_id, is_gunu, baslangic, bitis, kategori, task_id) VALUES
         ($1, $2, '2026-11-24T06:00Z', '2026-11-24T08:00Z', 'GOREV', $3), ($1, $2, '2026-11-24T08:00Z', '2026-11-24T09:00Z', 'MOLA', NULL)`,
      [id.ayse, G1, gorev],
    );
    auth = await createTestAuth();
    app = await buildApp(createDb(pool), { logger: false }, { userAuth: auth.userAuth });
  });

  afterAll(async () => {
    await app?.close();
    await pool?.end();
  });

  it("ekip lideri ekibini bütün sürelerle görür; raporlu gün 'izinli' görünür; başka ekip görünmez", async () => {
    const rows = await summaries("lider");
    expect(kim(rows)).toEqual(["ayse/2026-11-24/TAM", "ayse/2026-11-25/TAM"]);
    expect(rows[0]).toMatchObject({ gun_durumu: "NORMAL", mesai_sn: 32400, aktif_sn: 21600, gelis: "2026-11-24T06:00:00.000Z" });
    expect(rows[1]!.gun_durumu).toBe("IZIN");
  });

  it("departman müdürü alt ekipleri görür; ekip süzgeci alt birimlerle çalışır", async () => {
    expect(kim(await summaries("mudur"))).toEqual(["ayse/2026-11-24/TAM", "ayse/2026-11-25/TAM", "can/2026-11-24/TAM"]);
    expect(kim(await summaries("mudur", `from=${G1}&to=${G2}&ekip=B-B`))).toEqual(["can/2026-11-24/TAM"]);
    expect(kim(await summaries("mudur", `from=${G1}&to=${G2}&ekip=B-DEPT`))).toHaveLength(3);
    expect(kim(await summaries("mudur", `from=${G1}&to=${G2}&employee_id=${id.can}`))).toEqual(["can/2026-11-24/TAM"]);
  });

  it("ekip arkadaşı ve ofis müdürü yalnızca geliş-çıkışı görür", async () => {
    for (const k of ["ali", "ofis"] as const) {
      const rows = await summaries(k);
      const beklenen = k === "ali" ? ["ayse/2026-11-24/GELIS_CIKIS", "ayse/2026-11-25/GELIS_CIKIS"] : ["ayse/2026-11-24/GELIS_CIKIS", "ayse/2026-11-25/GELIS_CIKIS", "can/2026-11-24/GELIS_CIKIS"];
      expect(kim(rows)).toEqual(beklenen);
      expect(rows[0]).toMatchObject({ gelis: "2026-11-24T06:00:00.000Z", mesai_sn: null, aktif_sn: null });
      expect(rows[1]!.gun_durumu).toBe("IZIN");
    }
  });

  it("İK mesai toplamlarını görür, mola ve görev sürelerini görmez; raporlu günü türüyle görür", async () => {
    const rows = await summaries("ik", `from=${G1}&to=${G2}`, ["IK"]);
    expect(kim(rows)).toEqual(["ayse/2026-11-24/MESAI", "ayse/2026-11-25/MESAI", "can/2026-11-24/MESAI"]);
    expect(rows[0]).toMatchObject({ mesai_sn: 32400, aktif_sn: null });
    expect(rows[1]!.gun_durumu).toBe("RAPORLU");
  });

  it("çalışan kendi günlerini bütün sürelerle ve raporlu olarak görür", async () => {
    const rows = await summaries("ayse");
    expect(kim(rows)).toEqual(["ayse/2026-11-24/TAM", "ayse/2026-11-25/TAM"]);
    expect(rows[1]!.gun_durumu).toBe("RAPORLU");
  });

  it("aralık denetimi", async () => {
    expect((await get("mudur", `/summaries?from=${G2}&to=${G1}`)).statusCode).toBe(400);
    expect((await get("mudur", `/summaries?from=2026-01-01&to=2026-03-15`)).statusCode).toBe(400);
    expect((await get("mudur", `/summaries?from=${G1}&to=${G2}&ekip=YOK`)).statusCode).toBe(404);
  });

  it("zaman çizelgesi: yönetici gerekçeyle görür, çalışanın erişim kaydına yazılır", async () => {
    const gerekce = encodeURIComponent("Açıklanmamış süreyi kontrol ediyorum");
    const res = await get("lider", `/employees/${id.ayse}/timeline/${G1}?gerekce=${gerekce}`);
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.calisan.employee_id).toBe(id.ayse);
    expect(body.ozet).toMatchObject({ tarih: G1, kesin: true, mesai_sn: 32400 });
    expect(body.zaman_cizelgesi.map((e: { kategori: string }) => e.kategori)).toEqual(["GOREV", "MOLA"]);
    expect(body.gorevler).toEqual([{ id: gorev, baslik: "Teklif" }]);

    const log = (await get("ayse", "/me/access-log")).json().kayitlar;
    expect(log).toEqual([
      expect.objectContaining({ goruntuleyen: { employee_id: id.lider, ad_soyad: "lider" }, kapsam: `ZAMAN_CIZELGESI:${G1}`, gerekce: "Açıklanmamış süreyi kontrol ediyorum" }),
    ]);
    const raporlu = await get("mudur", `/employees/${id.ayse}/timeline/${G2}?gerekce=${gerekce}`);
    expect(raporlu.json().ozet.gun_durumu).toBe("IZIN");
  });

  it("zaman çizelgesi: ekip arkadaşı ve İK göremez; gerekçesiz ya da gelecek gün reddedilir", async () => {
    const gerekce = encodeURIComponent("Merak ettim, bakıyorum");
    expect((await get("ali", `/employees/${id.ayse}/timeline/${G1}?gerekce=${gerekce}`)).statusCode).toBe(403);
    expect((await get("ik", `/employees/${id.ayse}/timeline/${G1}?gerekce=${gerekce}`, ["IK"])).statusCode).toBe(403);
    expect((await get("lider", `/employees/${id.ayse}/timeline/${G1}`)).statusCode).toBe(400);
    expect((await get("lider", `/employees/${id.ayse}/timeline/${G1}?gerekce=kisa`)).statusCode).toBe(400);
    expect((await get("lider", `/employees/${id.ayse}/timeline/2099-01-01?gerekce=${gerekce}`)).statusCode).toBe(400);
    expect((await get("lider", `/employees/${randomUUID()}/timeline/${G1}?gerekce=${gerekce}`)).statusCode).toBe(404);
    const n = await pool.query(`SELECT count(*)::int AS n FROM access_log WHERE kapsam LIKE 'ZAMAN_CIZELGESI:%'`);
    expect(n.rows[0].n).toBe(2);
  });
});
