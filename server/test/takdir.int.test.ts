/**
 * SynergyHub 2. aşama (0048_takdir.sql): takdir jetonları ve kupalar. Haftada 5 jeton, bir kişiye en fazla 2;
 * kendine ve ayrılmış çalışana kupa verilmez. Kupa akışta herkese görünür, alana bildirim gider; İK gizler.
 * Sistem kupası aynı olay için bir kez verilir. TEST_DATABASE_URL tanımlı değilse atlanır; veritabanı sıfırlanır.
 */
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { CompanyPool, createDb } from "../src/db/client.js";
import { migrate } from "../src/db/migrate.js";
import { awardSystemKupa } from "../src/routes/recognitions.js";
import { appRolePool } from "./helpers/app-role.js";
import { createTestAuth, type TestAuth } from "./helpers/auth.js";

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)("Takdir kupaları (SynergyHub 2. aşama)", () => {
  let pool: pg.Pool;
  let appPool: pg.Pool;
  let db: ReturnType<typeof createDb>;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let auth: TestAuth;
  const id = { ayse: randomUUID(), john: randomUUID(), jan: randomUUID(), ik: randomUUID(), giden: randomUUID(), b1: randomUUID(), b2: randomUUID(), b3: randomUUID() };

  const call = async (kim: string, method: "GET" | "POST", path: string, payload?: unknown, roller: string[] = []) =>
    app.inject({
      method,
      url: `/api/v1${path}`,
      headers: { authorization: `Bearer ${await auth.userToken(kim, roller.length ? { roller } : {})}` },
      ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
    });
  const ver = (kim: string, alan: string, puan: number = 10, mesaj = "Gece yarısı üretim hatasını buldu, teşekkürler") =>
    call(kim, "POST", "/recognitions", { alan_id: alan, puan, mesaj });

  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: url });
    await admin.connect();
    await admin.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await admin.end();
    await migrate(url!, () => {});
    pool = new CompanyPool({ connectionString: url });
    appPool = appRolePool(url!);
    db = createDb(appPool);
    await pool.query(
      `INSERT INTO employees (id, crm_personel_id, ad_soyad, eposta, sehir, saat_dilimi, calisma_turu, aktif, ise_giris) VALUES
         ($1, 'P-AYSE', 'Ayşe', 'ayse@firma.test', 'İstanbul', 'Europe/Istanbul', 'TAM_ZAMANLI', true, '2020-01-06'),
         ($2, 'P-JOHN', 'John', 'john@firma.test', 'Boston', 'America/New_York', 'SERBEST', true, '2020-01-06'),
         ($3, 'P-JAN', 'Jan', 'jan@firma.test', 'Berlin', 'Europe/Berlin', 'SERBEST', true, '2020-01-06'),
         ($4, 'P-IK', 'İK', 'ik@firma.test', 'Ankara', 'Europe/Istanbul', 'TAM_ZAMANLI', true, '2020-01-06'),
         ($5, 'P-GIDEN', 'Giden', 'giden@firma.test', NULL, 'Europe/Istanbul', 'TAM_ZAMANLI', false, '2020-01-06'),
         ($6, 'P-B1', 'Bir', 'b1@firma.test', NULL, 'Europe/Istanbul', 'TAM_ZAMANLI', true, '2020-01-06'),
         ($7, 'P-B2', 'İki', 'b2@firma.test', NULL, 'Europe/Istanbul', 'TAM_ZAMANLI', true, '2020-01-06'),
         ($8, 'P-B3', 'Üç', 'b3@firma.test', NULL, 'Europe/Istanbul', 'TAM_ZAMANLI', true, '2020-01-06')`,
      [id.ayse, id.john, id.jan, id.ik, id.giden, id.b1, id.b2, id.b3],
    );
    auth = await createTestAuth();
    app = await buildApp(db, { logger: false }, { userAuth: auth.userAuth, agentAuth: auth.agentAuth });
  });

  afterAll(async () => {
    await app?.close();
    await appPool?.end();
    await pool?.end();
  });

  it("kupa verilir: puanını veren seçer, türü yoktur, akışta görünür, alana bildirim gider, denetime yazılır", async () => {
    const r = await ver("P-AYSE", id.john, 20);
    expect(r.statusCode, r.body).toBe(201);
    expect(r.json()).toMatchObject({
      kupa: "KUPA",
      puan: 20,
      veren: { employee_id: id.ayse, ad_soyad: "Ayşe", sehir: "İstanbul" },
      alan: { employee_id: id.john, sehir: "Boston" },
      gizlendi: null,
    });
    // Serbest uzman da verir ve alır; akışı herkes görür.
    expect((await ver("P-JOHN", id.jan, 15)).statusCode).toBe(201);
    const akis = (await call("P-B1", "GET", "/recognitions")).json();
    expect(akis.kupalar.map((k: { kupa: string; puan: number }) => [k.kupa, k.puan])).toEqual([["KUPA", 15], ["KUPA", 20]]);
    expect(akis.devam).toBeNull();

    const { rows: bildirim } = await pool.query(`SELECT tur, baslik, govde, baglanti FROM notifications WHERE alici_id = $1`, [id.john]);
    expect(bildirim).toEqual([
      { tur: "TAKDIR", baslik: "Kupa (+20)", govde: "Ayşe sana kupa gönderdi", baglanti: { ekran: "takdir", kupa_id: r.json().id } },
    ]);
    const { rows: denetim } = await pool.query(`SELECT yapan, islem FROM audit_log WHERE hedef = $1`, [`recognition:${r.json().id}`]);
    expect(denetim).toEqual([{ yapan: id.ayse, islem: "KUPA_VER" }]);
  });

  it("kendine, ayrılmış çalışana ve 10, 15, 20 dışında puanla verilmez; gerekçe en az 10 karakter", async () => {
    expect((await ver("P-AYSE", id.ayse)).json().hata).toBe("Kendine kupa veremezsin");
    expect((await ver("P-AYSE", id.giden)).json().hata).toBe("Ayrılmış bir çalışana kupa verilmez");
    expect((await ver("P-AYSE", randomUUID())).statusCode).toBe(404);
    expect((await ver("P-AYSE", id.jan, 25)).statusCode).toBe(400);
    expect((await call("P-AYSE", "POST", "/recognitions", { alan_id: id.jan, mesaj: "Puansız teşekkür olmaz" })).statusCode).toBe(400);
    expect((await ver("P-AYSE", id.jan, 10, "sağol")).statusCode).toBe(400);
  });

  it("haftada 5 jeton, bir kişiye en fazla 2; durum /recognitions/me'de", async () => {
    // Ayşe bu hafta John'a 1 kupa verdi.
    expect((await ver("P-AYSE", id.john)).statusCode).toBe(201);
    const ucuncu = await ver("P-AYSE", id.john);
    expect(ucuncu.statusCode).toBe(409);
    expect(ucuncu.json().hata).toBe("Bir kişiye haftada en fazla 2 kupa verilir");
    for (const alan of [id.b1, id.b2, id.b3]) expect((await ver("P-AYSE", alan)).statusCode).toBe(201);
    const altinci = await ver("P-AYSE", id.jan);
    expect(altinci.statusCode).toBe(409);
    expect(altinci.json().hata).toBe("Bu haftaki 5 jetonunu harcadın; pazartesi yenilenir");

    const ben = (await call("P-AYSE", "GET", "/recognitions/me")).json();
    expect(ben).toMatchObject({ haftalik_jeton: 5, kalan_jeton: 0, kisi_basi_haftalik: 2 });
    expect(new Date(`${ben.hafta}T00:00:00Z`).getUTCDay()).toBe(1);
    expect(ben.bu_hafta_verilen).toContainEqual({ employee_id: id.john, adet: 2 });

    const john = (await call("P-JOHN", "GET", "/recognitions/me")).json();
    expect(john.kalan_jeton).toBe(4);
    expect(john.aldiklarim).toMatchObject({ toplam: { adet: 2, puan: 30 }, bu_ay: { adet: 2, puan: 30 } });
    expect(john.aldiklarim.kupa_basina).toMatchObject({ KUPA: 2, BILGELIK: 0 });
  });

  it("accepts the kind older desktop apps send and stores points without a kind", async () => {
    const r = await call("P-IK", "POST", "/recognitions", { alan_id: id.jan, kupa: "KRIZ", mesaj: "Eski sürümden teşekkürler" });
    expect(r.statusCode, r.body).toBe(201);
    expect(r.json()).toMatchObject({ kupa: "KUPA", puan: 20 });
    await pool.query("DELETE FROM recognitions WHERE id = $1", [r.json().id]);
  });

  it("geçen haftanın kupaları bu haftanın hakkından düşmez", async () => {
    await pool.query(`UPDATE recognitions SET hafta = hafta - 7 WHERE veren_id = $1`, [id.ayse]);
    expect((await call("P-AYSE", "GET", "/recognitions/me")).json().kalan_jeton).toBe(5);
    expect((await ver("P-AYSE", id.john)).statusCode).toBe(201);
  });

  it("eşzamanlı istekler haftalık hakkı aşamaz", async () => {
    const sonuc = await Promise.all([id.ayse, id.john, id.ik, id.b1, id.b2, id.b3, id.ayse].map((alan, i) =>
      i === 0 ? Promise.resolve(null) : ver("P-JAN", alan)));
    const kodlar = sonuc.filter(Boolean).map((r) => r!.statusCode).sort();
    expect(kodlar.filter((k) => k === 201)).toHaveLength(5);
    expect(kodlar.filter((k) => k === 409)).toHaveLength(1);
  });

  it("kişi süzgeci ve sayfalama", async () => {
    const john = (await call("P-B1", "GET", `/recognitions?kisi=${id.john}`)).json();
    expect(john.kupalar.every((k: { alan: { employee_id: string }; veren: { employee_id: string } }) =>
      k.alan.employee_id === id.john || k.veren.employee_id === id.john)).toBe(true);
    const s1 = (await call("P-B1", "GET", "/recognitions?limit=3")).json();
    expect(s1.kupalar).toHaveLength(3);
    const s2 = (await call("P-B1", "GET", `/recognitions?limit=3&once=${s1.devam}`)).json();
    expect(s2.kupalar[0].id).not.toBe(s1.kupalar[2].id);
    expect(new Date(s2.kupalar[0].zaman) <= new Date(s1.kupalar[2].zaman)).toBe(true);
  });

  it("İK gizler: akıştan ve puandan düşer, gerekçeyi veren ve alan görür; başkası gizleyemez", async () => {
    const k = (await call("P-B1", "GET", `/recognitions?kisi=${id.b2}`)).json().kupalar[0];
    const yasak = await call("P-B1", "POST", `/recognitions/${k.id}/hide`, { gerekce: "Uygunsuz ifade içeriyor" });
    expect(yasak.statusCode).toBe(403);
    const once = (await call("P-B2", "GET", "/recognitions/me")).json().aldiklarim.toplam;
    const r = await call("P-IK", "POST", `/recognitions/${k.id}/hide`, { gerekce: "Uygunsuz ifade içeriyor" }, ["IK"]);
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json().gizlendi).toMatchObject({ gerekce: "Uygunsuz ifade içeriyor" });
    expect((await call("P-IK", "POST", `/recognitions/${k.id}/hide`, { gerekce: "Uygunsuz ifade içeriyor" }, ["IK"])).statusCode).toBe(409);

    const ids = async (kim: string, roller: string[] = []) =>
      ((await call(kim, "GET", "/recognitions?limit=100", undefined, roller)).json().kupalar as { id: string }[]).map((x) => x.id);
    expect(await ids("P-B1")).not.toContain(k.id);
    expect(await ids("P-B2")).toContain(k.id);
    expect(await ids("P-IK", ["IK"])).toContain(k.id);
    const sonra = (await call("P-B2", "GET", "/recognitions/me")).json().aldiklarim.toplam;
    expect(sonra).toEqual({ adet: once.adet - 1, puan: once.puan - k.puan });
  });

  it("sistem kupası aynı olay için bir kez verilir ve bildirilir", async () => {
    const ilk = await db.transaction((tx) => awardSystemKupa(tx, { alan_id: id.jan, kupa: "BILGELIK", mesaj: "Soruya aydınlatıcı yanıt", kaynak: "soru:1" }));
    const tekrar = await db.transaction((tx) => awardSystemKupa(tx, { alan_id: id.jan, kupa: "BILGELIK", mesaj: "Soruya aydınlatıcı yanıt", kaynak: "soru:1" }));
    expect(ilk).toBeTruthy();
    expect(tekrar).toBeNull();
    const { rows } = await pool.query(`SELECT puan, veren_id FROM recognitions WHERE id = $1`, [ilk]);
    expect(rows).toEqual([{ puan: 15, veren_id: null }]);
    const { rows: b } = await pool.query(`SELECT baslik, govde FROM notifications WHERE anahtar = $1`, [`takdir:${ilk}`]);
    expect(b).toEqual([{ baslik: "Bilgelik Kupası (+15)", govde: "Kupa kazandın" }]);
  });

  it("kişi listesi etkin çalışanlardır, izleyen hariç", async () => {
    const r = (await call("P-AYSE", "GET", "/recognitions/people")).json();
    const adlar = r.kisiler.map((k: { ad_soyad: string }) => k.ad_soyad);
    expect(adlar).toContain("John");
    expect(adlar).not.toContain("Ayşe");
    expect(adlar).not.toContain("Giden");
  });

  it("aynı kişinin eşzamanlı gönderimleri bağlantı havuzunu kilitlemez", async () => {
    // Gönderim işlem içinde kilit tutarken havuzdan okursa havuz (10 bağlantı) dolunca istekler birbirini bekler.
    const alanlar = [id.b1, id.b2, id.ayse, id.jan, id.john, id.ik];
    const yanitlar = await Promise.all(Array.from({ length: 14 }, (_, i) => ver("P-B3", alanlar[i % alanlar.length]!, 10, `Eşzamanlı teşekkür ${i}`)));
    const kodlar = yanitlar.map((r) => r.statusCode);
    expect(kodlar.every((k) => k === 201 || k === 409), kodlar.join(",")).toBe(true);
    expect(kodlar.filter((k) => k === 201)).toHaveLength(5);
  }, 20_000);
});
