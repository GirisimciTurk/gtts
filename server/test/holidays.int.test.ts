/**
 * Tatil takvimi (GET/PUT /holidays) ve İK'nın izin türü yönetimi. TEST_DATABASE_URL tanımlı değilse atlanır;
 * veritabanı sıfırlanır. İzin türleri göçün varsayılanlarıdır: 1 yıllık (gün), 2 yarım gün.
 */
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { CompanyPool, createDb, type Db } from "../src/db/client.js";
import { migrate } from "../src/db/migrate.js";
import { bayramDays, ensureCalendar, istanbulYearMonth, religiousHolidays, TR_FIXED_HOLIDAYS } from "../src/compute/holidays.js";
import { createTestAuth, type TestAuth } from "./helpers/auth.js";

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)("tatil takvimi ve izin türleri", () => {
  let pool: pg.Pool;
  let db: Db;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let auth: TestAuth;
  const kisiler = ["ali", "ayse", "veli", "lider", "ik", "bob"] as const;
  const id = Object.fromEntries(kisiler.map((k) => [k, randomUUID()])) as Record<(typeof kisiler)[number], string>;
  const birim = randomUUID();
  const IK = { roller: ["IK"] };

  const call = async (kim: string, method: "GET" | "POST" | "PUT" | "PATCH", path: string, payload?: object, claims?: object) =>
    app.inject({ method, url: `/api/v1${path}`, headers: { authorization: `Bearer ${await auth.userToken(kim, claims as Record<string, unknown>)}` }, payload });
  const bakiye = async (kim: string) => (await call(kim, "GET", `/leave-balances/${id[kim as "ali"]}`)).json().bakiye_gun;
  const talep = async (kim: string, aralik: object, leave_type_id = 1) => {
    const res = await call(kim, "POST", "/leave-requests", { id: randomUUID(), leave_type_id, aralik });
    expect(res.statusCode).toBe(201);
    return res.json() as { id: string; dusulen_gun: number };
  };
  const sabitler2027 = TR_FIXED_HOLIDAYS.map((h) => ({
    tarih: `2027-${h.ay_gun}`, ad: h.ad, kapsam: h.kapsam, tur: "RESMI", ...(h.baslangic_saati ? { baslangic_saati: h.baslangic_saati } : {}),
  }));
  const ramazan = [
    { tarih: "2027-03-09", ad: "Ramazan Bayramı Arifesi", kapsam: "OGLEDEN_SONRA", tur: "RESMI" },
    { tarih: "2027-03-10", ad: "Ramazan Bayramı 1. gün", kapsam: "TAM", tur: "RESMI" },
  ];

  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: url });
    await admin.connect();
    await admin.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await admin.end();
    await migrate(url!, () => {});
    pool = new CompanyPool({ connectionString: url });
    db = createDb(pool);
    await pool.query(`INSERT INTO offices (id, ad, kod) VALUES (1, 'Merkez', 'IST'), (2, 'Ankara', 'ANK')`);
    for (const k of kisiler) {
      await pool.query(
        `INSERT INTO employees (id, crm_personel_id, ad_soyad, mesai_baslangic, mesai_bitis, office_id, ulke, saat_dilimi)
         VALUES ($1, $2, $2, '09:00', '18:00', $3, $4, $5)`,
        [id[k], k, k === "veli" ? 2 : 1, k === "bob" ? "US" : "TR", k === "bob" ? "America/New_York" : "Europe/Istanbul"],
      );
    }
    await pool.query(`INSERT INTO org_units (id, ad, tur, yonetici_id) VALUES ($1, 'Ekip A', 'EKIP', $2)`, [birim, id.lider]);
    for (const k of ["ali", "ayse", "veli", "lider"] as const) {
      await pool.query(`INSERT INTO unit_memberships (employee_id, unit_id, baslangic) VALUES ($1, $2, '2026-01-01')`, [id[k], birim]);
    }
    for (const k of ["ali", "ayse", "veli"] as const) {
      await pool.query(`INSERT INTO leave_balances (employee_id, hareket, gun, gerekce) VALUES ($1, 'HAK_EDIS', 14, 'test')`, [id[k]]);
    }
    auth = await createTestAuth();
    app = await buildApp(db, { logger: false }, { userAuth: auth.userAuth });
  });

  afterAll(async () => {
    await app?.close();
    await pool?.end();
  });

  it("bayram günleri: arife bir gün önce yarım gün; Ramazan 3, Kurban 4 gün; arife önceki yıla düşebilir", () => {
    expect(bayramDays("RAMAZAN", "2027-03-09")).toEqual([
      { tarih: "2027-03-08", ad: "Ramazan Bayramı Arifesi", kapsam: "OGLEDEN_SONRA", baslangic_saati: "13:00" },
      { tarih: "2027-03-09", ad: "Ramazan Bayramı 1. gün", kapsam: "TAM", baslangic_saati: null },
      { tarih: "2027-03-10", ad: "Ramazan Bayramı 2. gün", kapsam: "TAM", baslangic_saati: null },
      { tarih: "2027-03-11", ad: "Ramazan Bayramı 3. gün", kapsam: "TAM", baslangic_saati: null },
    ]);
    expect(bayramDays("KURBAN", "2030-01-01").map((h) => h.tarih)).toEqual(["2029-12-31", "2030-01-01", "2030-01-02", "2030-01-03", "2030-01-04"]);
    expect(religiousHolidays(2027).map((h) => h.tarih)).toEqual([
      "2027-03-08", "2027-03-09", "2027-03-10", "2027-03-11", "2027-05-15", "2027-05-16", "2027-05-17", "2027-05-18", "2027-05-19",
    ]);
    expect(religiousHolidays(2099)).toEqual([]);
  });

  it("Türkiye takvimi sabit tatiller ve arifeleriyle dini bayramlarla açılır; açılış bir kez olur", async () => {
    const res = await call("ali", "GET", "/holidays?yil=2027");
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.takvim).toEqual({ yil: 2027, ulke: "TR", onaylandi: false, onaylayan: null, onay_zamani: null });
    expect(body.tatiller).toHaveLength(8 + 9);
    expect(body.tatiller.every((t: { sabit: boolean }) => t.sabit)).toBe(true);
    expect(body.tatiller.find((t: { tarih: string }) => t.tarih === "2027-10-28")).toMatchObject({ kapsam: "OGLEDEN_SONRA", baslangic_saati: "13:00" });
    expect(body.tatiller.find((t: { tarih: string }) => t.tarih === "2027-05-15")).toMatchObject({
      ad: "Kurban Bayramı Arifesi", kapsam: "OGLEDEN_SONRA", baslangic_saati: "13:00", tur: "RESMI", ofis_kodu: null,
    });
    expect(body.oneriler).toEqual([]);
    expect(body.hatirlatmalar).toEqual([]); // yalnızca İK'ya
    expect(await ensureCalendar(db, 2027, "TR")).toBe(false);
    expect((await pool.query(`SELECT count(*)::int AS n FROM holidays WHERE tarih BETWEEN '2027-01-01' AND '2027-12-31'`)).rows[0].n).toBe(17);

    // ABD takviminde sabit tatil gelmez; varsayılan ülke izleyeninki.
    const us = (await call("bob", "GET", "/holidays?yil=2027")).json();
    expect(us.takvim.ulke).toBe("US");
    expect(us.tatiller).toEqual([]);
  });

  it("İK'ya onaylanmamış takvim için hatırlatma döner", async () => {
    const { yil, ay } = istanbulYearMonth(new Date());
    const h = (await call("ik", "GET", "/holidays?yil=2027", undefined, IK)).json().hatirlatmalar as { yil: number; ulke: string }[];
    expect(h).toContainEqual(expect.objectContaining({ yil, ulke: "TR" }));
    expect(h).toContainEqual(expect.objectContaining({ yil, ulke: "US" }));
    if (ay === 12) expect(h).toContainEqual(expect.objectContaining({ yil: yil + 1, ulke: "TR" }));
  });

  it("arifede izin yarım gün düşer; İK'nın kaldırdığı bayram günü geri gelmez", async () => {
    // 8 Mart 2027 Pazartesi Ramazan arifesi: tam gün izin 0,5 gün düşer.
    const r = await talep("ali", { kapsam: "GUN", ilk_gun: "2027-03-08", son_gun: "2027-03-08" });
    expect(r.dusulen_gun).toBe(0.5);
    expect((await call("ali", "POST", `/leave-requests/${r.id}/cancel`, {})).statusCode).toBe(204);

    // Aşağıdaki denemeler kendi bayram günlerini girer: hazır günler kaldırılır ve geri gelmez.
    const res = (await call("ik", "PUT", "/holidays?yil=2027", { tatiller: sabitler2027 }, IK)).json();
    expect(res.tatiller).toHaveLength(8);
    expect(res.oneriler).toEqual([]);
    expect(await ensureCalendar(db, 2027, "TR")).toBe(false);
    expect((await call("ali", "GET", "/holidays?yil=2027")).json().tatiller).toHaveLength(8);
  });

  it("yalnızca İK değiştirir; liste doğrulanır", async () => {
    expect((await call("ali", "PUT", "/holidays?yil=2027", { tatiller: sabitler2027 })).statusCode).toBe(403);
    const put = (tatiller: object[]) => call("ik", "PUT", "/holidays?yil=2027", { tatiller }, IK);
    expect((await put([{ tarih: "2028-01-01", ad: "Yılbaşı", tur: "RESMI" }])).statusCode).toBe(400);
    expect((await put([{ tarih: "2027-03-09", ad: "X", kapsam: "TAM", baslangic_saati: "13:00", tur: "RESMI" }])).statusCode).toBe(400);
    expect((await put([{ tarih: "2027-03-09", ad: "X", tur: "SIRKET", ofis_kodu: "YOK" }])).statusCode).toBe(400);
    expect((await put([{ tarih: "2027-03-09", ad: "X", tur: "SIRKET" }, { tarih: "2027-03-09", ad: "X", tur: "SIRKET" }])).statusCode).toBe(400);
  });

  let yillik: string;
  let ogleden: string;
  let sabah: string;

  it("bayram eklenince izin düşümleri güncellenir; onaylı izinde fark bakiyeye döner", async () => {
    // Ali: 10–12 Mart 2027 (Çar–Cum) 3 gün, onaylı. Ayşe: 9 Mart öğleden sonra, Veli (Ankara): 9 Mart sabah; bekliyor.
    yillik = (await talep("ali", { kapsam: "GUN", ilk_gun: "2027-03-10", son_gun: "2027-03-12" })).id;
    expect((await call("lider", "POST", `/leave-requests/${yillik}/decision`, { karar: "ONAYLA" })).statusCode).toBe(200);
    expect(await bakiye("ali")).toBe(11);
    ogleden = (await talep("ayse", { kapsam: "YARIM_GUN", tarih: "2027-03-09", yarim: "OGLEDEN_SONRA" }, 2)).id;
    sabah = (await talep("veli", { kapsam: "YARIM_GUN", tarih: "2027-03-09", yarim: "SABAH" }, 2)).id;
    const auditOnce = (await pool.query(`SELECT coalesce(max(id), 0) AS m FROM audit_log`)).rows[0].m;

    const res = await call("ik", "PUT", "/holidays?yil=2027", { tatiller: [...sabitler2027, ...ramazan] }, IK);
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.tatiller).toHaveLength(10);
    expect(body.tatiller.find((t: { ad: string }) => t.ad === "Ramazan Bayramı 1. gün")).toMatchObject({ sabit: false, ofis_kodu: null });
    expect(body.duzeltilen_izinler).toHaveLength(2);
    expect(body.duzeltilen_izinler).toContainEqual({ id: yillik, employee_id: id.ali, onceki_gun: 3, yeni_gun: 2 });
    expect(body.duzeltilen_izinler).toContainEqual({ id: ogleden, employee_id: id.ayse, onceki_gun: 0.5, yeni_gun: 0 });
    expect(await bakiye("ali")).toBe(12);
    const { rows } = await pool.query(`SELECT id, dusulen_gun::float AS gun FROM leave_requests WHERE id = $1`, [sabah]);
    expect(rows[0].gun).toBe(0.5);

    const audit = await pool.query(
      `SELECT islem, ayrinti FROM audit_log WHERE islem IN ('TATIL_TAKVIMI_DEGISIKLIK', 'IZIN_DUSUM_DUZELTME') AND id > $1 ORDER BY id`,
      [auditOnce],
    );
    expect(audit.rows.map((r) => r.islem).sort()).toEqual(["IZIN_DUSUM_DUZELTME", "IZIN_DUSUM_DUZELTME", "TATIL_TAKVIMI_DEGISIKLIK"]);
    expect(audit.rows.find((r) => r.islem === "TATIL_TAKVIMI_DEGISIKLIK").ayrinti.eklenen).toHaveLength(2);

    // Aynı liste tekrar gönderilince değişiklik olmaz.
    const again = (await call("ik", "PUT", "/holidays?yil=2027", { tatiller: [...sabitler2027, ...ramazan] }, IK)).json();
    expect(again.duzeltilen_izinler).toEqual([]);
  });

  it("kaldırılan tatil pasif olur, izin düşümü geri gelir; yeniden eklenince açılır", async () => {
    const res = (await call("ik", "PUT", "/holidays?yil=2027", { tatiller: sabitler2027 }, IK)).json();
    expect(res.tatiller).toHaveLength(8);
    expect(res.duzeltilen_izinler).toContainEqual({ id: yillik, employee_id: id.ali, onceki_gun: 2, yeni_gun: 3 });
    expect(await bakiye("ali")).toBe(11);
    const { rows } = await pool.query(`SELECT aktif FROM holidays WHERE ad = 'Ramazan Bayramı 1. gün' AND tarih = '2027-03-10'`);
    expect(rows).toEqual([{ aktif: false }]);

    const back = (await call("ik", "PUT", "/holidays?yil=2027", { tatiller: [...sabitler2027, ...ramazan] }, IK)).json();
    expect(back.tatiller).toHaveLength(10);
    expect(await bakiye("ali")).toBe(12);
    expect((await pool.query(`SELECT count(*)::int AS n FROM holidays WHERE ad = 'Ramazan Bayramı 1. gün' AND tarih = '2027-03-10'`)).rows[0].n).toBe(1);
  });

  it("ofise özel şirket tatili yalnızca o ofisin çalışanını etkiler; hesaplanmış günler yeniden hesaplanır", async () => {
    await pool.query(`INSERT INTO holiday_calendars (yil, ulke) VALUES (2026, 'TR') ON CONFLICT DO NOTHING`);
    await pool.query(`INSERT INTO daily_summaries (employee_id, is_gunu) VALUES ($1, '2026-11-20'), ($2, '2026-11-20')`, [id.ali, id.veli]);
    await pool.query(`DELETE FROM recompute_queue`);
    const res = await call("ik", "PUT", "/holidays?yil=2026", { tatiller: [{ tarih: "2026-11-20", ad: "Köprü", tur: "SIRKET", ofis_kodu: "ANK" }] }, IK);
    expect(res.statusCode).toBe(200);
    expect(res.json().tatiller).toEqual([expect.objectContaining({ ofis_kodu: "ANK", tur: "SIRKET", sabit: false })]);
    const { rows } = await pool.query(`SELECT employee_id, is_gunu::text AS gun FROM recompute_queue`);
    expect(rows).toEqual([{ employee_id: id.veli, gun: "2026-11-20" }]);
  });

  it("takvim onaylanınca hatırlatma kalkar", async () => {
    const res = await call("ik", "PUT", "/holidays?yil=2027", { tatiller: [...sabitler2027, ...ramazan], onayla: true }, IK);
    expect(res.json().takvim).toMatchObject({ onaylandi: true, onaylayan: id.ik });
    const h = res.json().hatirlatmalar as { yil: number; ulke: string }[];
    expect(h).not.toContainEqual(expect.objectContaining({ yil: 2027, ulke: "TR" }));
    expect((await pool.query(`SELECT count(*)::int AS n FROM audit_log WHERE islem = 'TATIL_TAKVIMI_ONAY'`)).rows[0].n).toBe(1);
  });

  it("onaylanmış takvime dini bayram eklenmez, eksikler öneri olarak döner", async () => {
    // 2026 önceki denemede açıldı; hazır satırları yokmuş gibi onaylanmış bir takvim kurulur.
    await pool.query(`DELETE FROM holidays WHERE tarih BETWEEN '2026-01-01' AND '2026-12-31' AND onaylayan IS NULL AND tur = 'RESMI'`);
    await pool.query(`UPDATE holiday_calendars SET onaylayan = $1, onay_zamani = now() WHERE yil = 2026 AND ulke = 'TR'`, [id.ik]);
    const body = (await call("ik", "GET", "/holidays?yil=2026", undefined, IK)).json();
    expect(body.tatiller.map((t: { ad: string }) => t.ad)).toEqual(["Köprü"]);
    expect(body.oneriler.map((t: { tarih: string }) => t.tarih)).toEqual(religiousHolidays(2026).map((h) => h.tarih));
    expect(body.oneriler[0]).toEqual({ tarih: "2026-03-19", ad: "Ramazan Bayramı Arifesi", kapsam: "OGLEDEN_SONRA", baslangic_saati: "13:00" });

    // İK öneriyi listeye ekleyip kaydeder; öneri kalkar, takvim onaylı kalır.
    const yeni = [
      { tarih: "2026-11-20", ad: "Köprü", tur: "SIRKET", ofis_kodu: "ANK" },
      ...body.oneriler.map((o: { tarih: string; ad: string; kapsam: string; baslangic_saati: string | null }) => ({ ...o, tur: "RESMI" })),
    ];
    const res = (await call("ik", "PUT", "/holidays?yil=2026", { tatiller: yeni }, IK)).json();
    expect(res.tatiller).toHaveLength(10);
    expect(res.oneriler).toEqual([]);
    expect(res.takvim.onaylandi).toBe(true);
  });

  it("İK izin türü ekler, değiştirir ve pasifleştirir", async () => {
    const yeni = { ad: "Babalık izni", birim: "GUN", bakiyeden_duser: false };
    expect((await call("ali", "POST", "/leave-types", yeni)).statusCode).toBe(403);
    const res = await call("ik", "POST", "/leave-types", yeni, IK);
    expect(res.statusCode).toBe(201);
    const tur = res.json();
    expect(tur).toMatchObject({ ...yeni, ozel_nitelikli: false, aktif: true });
    expect((await call("ik", "POST", "/leave-types", { ...yeni, ad: "babalık izni" }, IK)).statusCode).toBe(409);

    expect((await call("ali", "PATCH", `/leave-types/${tur.id}`, { aktif: false })).statusCode).toBe(403);
    expect((await call("ik", "PATCH", `/leave-types/999`, { aktif: false }, IK)).statusCode).toBe(404);
    expect((await call("ik", "PATCH", `/leave-types/${tur.id}`, { ad: "Yıllık ücretli izin" }, IK)).statusCode).toBe(409);
    const pasif = await call("ik", "PATCH", `/leave-types/${tur.id}`, { aktif: false, ad: "Babalık izni (eski)" }, IK);
    expect(pasif.json()).toMatchObject({ id: tur.id, ad: "Babalık izni (eski)", aktif: false, birim: "GUN" });

    const liste = (await call("ali", "GET", "/leave-types?hepsi=true")).json().turler;
    expect(liste.map((t: { id: number }) => t.id)).not.toContain(tur.id); // İK değil: yalnızca etkinler
    const ikListe = (await call("ik", "GET", "/leave-types?hepsi=true", undefined, IK)).json().turler;
    expect(ikListe.find((t: { id: number }) => t.id === tur.id)).toMatchObject({ aktif: false });
    const red = await call("ali", "POST", "/leave-requests", {
      id: randomUUID(), leave_type_id: tur.id, aralik: { kapsam: "GUN", ilk_gun: "2027-04-05", son_gun: "2027-04-05" },
    });
    expect(red.statusCode).toBe(400);
    const audit = await pool.query(`SELECT islem FROM audit_log WHERE islem LIKE 'IZIN_TURU_%' ORDER BY id`);
    expect(audit.rows.map((r) => r.islem)).toEqual(["IZIN_TURU_EKLE", "IZIN_TURU_DEGISTIR"]);
  });
});
