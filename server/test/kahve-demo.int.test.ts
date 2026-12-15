/**
 * SynergyHub 7. aşama (0053_kahve_demo_day.sql): Kahve Ruleti ve Haftalık Global Demo Day. Saat enjekte edilir:
 * 7 Aralık 2026 haftası (İstanbul), Demo Day cuma 11 Aralık 17:00 İstanbul (14:00 UTC).
 * TEST_DATABASE_URL tanımlı değilse atlanır; veritabanı sıfırlanır.
 */
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { CompanyPool, createDb } from "../src/db/client.js";
import { migrate } from "../src/db/migrate.js";
import { eslestir, matchCoffee, sweepCoffee, type Katilimci } from "../src/coffee.js";
import { withViewer } from "../src/db/client.js";
import { demoHaftasi, demoZamanlari } from "../src/routes/demo-day.js";
import { appRolePool } from "./helpers/app-role.js";
import { createTestAuth, type TestAuth } from "./helpers/auth.js";

const url = process.env.TEST_DATABASE_URL;

describe("Kahve Ruleti eşleştirmesi (saf)", () => {
  const k = (id: string, sehir: string, saat_dilimi: string): Katilimci => ({ id, sehir, saat_dilimi });
  const ist = (id: string) => k(id, "İstanbul", "Europe/Istanbul");
  const sirali = (n: number) => n - 1; // karıştırmayı sabitler (her adımda son eleman yerinde kalır)

  it("farklı şehirleri eşler; tek sayıda bir grup üçlü olur; tek kişi eşleşmez", () => {
    const kisiler = [ist("a"), ist("b"), k("c", "Boston", "America/New_York"), k("d", "Berlin", "Europe/Berlin"), ist("e")];
    const g = eslestir(kisiler, new Set(), sirali);
    expect(g.map((x) => x.length).sort()).toEqual([2, 3]);
    expect(g.flat().map((x) => x.id).sort()).toEqual(["a", "b", "c", "d", "e"]);
    const ikili = g.find((x) => x.length === 2)!;
    expect(ikili[0]!.sehir).not.toBe(ikili[1]!.sehir);
    expect(eslestir([ist("a")], new Set())).toEqual([]);
    expect(eslestir([], new Set())).toEqual([]);
  });

  it("son haftaların eşini mümkünse tekrar etmez; şehir farkı önce gelir", () => {
    const kisiler = [ist("a"), k("b", "Boston", "America/New_York"), ist("c"), k("d", "Berlin", "Europe/Berlin")];
    for (let i = 0; i < 20; i++) {
      const g = eslestir(kisiler, new Set(["a|b"]));
      const es = (x: string) => g.find((y) => y.some((z) => z.id === x))!.find((z) => z.id !== x)!.id;
      expect(es("a")).toBe("d");
      expect(es("b")).toBe("c");
    }
    // Yalnızca aynı şehirden iki kişi varsa yine eşleşirler.
    expect(eslestir([ist("a"), ist("b")], new Set(["a|b"]))).toHaveLength(1);
  });

  it("Demo Day zamanları İstanbul takvimiyle", () => {
    expect(demoHaftasi(new Date("2026-12-13T20:59:00Z"))).toBe("2026-12-07"); // pazar 23:59 İstanbul
    expect(demoHaftasi(new Date("2026-12-13T21:00:00Z"))).toBe("2026-12-14"); // pazartesi 00:00 İstanbul
    const z = demoZamanlari("2026-12-07");
    expect(z.baslangic.toISOString()).toBe("2026-12-11T14:00:00.000Z");
    expect(z.bitis.toISOString()).toBe("2026-12-11T14:15:00.000Z");
    expect(z.kapanis.toISOString()).toBe("2026-12-13T21:00:00.000Z");
  });
});

describe.skipIf(!url)("Kahve Ruleti ve Demo Day (SynergyHub 7. aşama)", () => {
  let pool: pg.Pool;
  let appPool: pg.Pool;
  let db: ReturnType<typeof createDb>;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let auth: TestAuth;
  let saat = new Date("2026-12-07T06:00:00Z");
  const id = { ik: randomUUID(), ali: randomUUID(), ayse: randomUUID(), john: randomUUID(), jan: randomUUID(), giden: randomUUID() };
  const ROLLER: Record<string, string[]> = { "P-IK": ["IK"] };

  const call = async (kim: string, method: "GET" | "POST" | "PUT" | "DELETE", path: string, payload?: unknown) =>
    app.inject({
      method,
      url: `/api/v1${path}`,
      headers: { authorization: `Bearer ${await auth.userToken(kim, ROLLER[kim] ? { roller: ROLLER[kim] } : {})}` },
      ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
    });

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
         ($1, 'P-IK', 'İnsan Kaynakları', 'ik@firma.test', 'İstanbul', 'Europe/Istanbul', 'TAM_ZAMANLI', true, '2020-01-06'),
         ($2, 'P-ALI', 'Ali', 'ali@firma.test', 'İstanbul', 'Europe/Istanbul', 'TAM_ZAMANLI', true, '2020-01-06'),
         ($3, 'P-AYSE', 'Ayşe', 'ayse@firma.test', 'Ankara', 'Europe/Istanbul', 'TAM_ZAMANLI', true, '2020-01-06'),
         ($4, 'P-JOHN', 'John', 'john@firma.test', 'Boston', 'America/New_York', 'SERBEST', true, '2020-01-06'),
         ($5, 'P-JAN', 'Jan', 'jan@firma.test', 'Berlin', 'Europe/Berlin', 'SERBEST', true, '2020-01-06'),
         ($6, 'P-GIDEN', 'Giden', 'giden@firma.test', 'Boston', 'America/New_York', 'SERBEST', false, '2020-01-06')`,
      [id.ik, id.ali, id.ayse, id.john, id.jan, id.giden],
    );
    auth = await createTestAuth();
    app = await buildApp(db, { logger: false }, { userAuth: auth.userAuth, agentAuth: auth.agentAuth, saat: () => saat });
  });

  afterAll(async () => {
    await app?.close();
    await appPool?.end();
    await pool?.end();
  });

  it("katılım gönüllü; haftada bir eşleşme; herkes görüştük deyince Sinerji Kupası", async () => {
    for (const kim of ["P-ALI", "P-JOHN", "P-JAN"]) {
      const r = await call(kim, "PUT", "/coffee/optin", { katil: true });
      expect(r.statusCode, r.body).toBe(200);
      expect(r.json()).toMatchObject({ katiliyor: true, hafta: "2026-12-07", bu_hafta_eslesti: false, eslesmeler: [] });
    }
    // Ayrılan kişinin katılımı eşleşmeye girmez; katılmayan Ayşe eşleşmez.
    await pool.query(`INSERT INTO coffee_optins (employee_id) VALUES ($1)`, [id.giden]);

    expect(await matchCoffee(db, saat)).toEqual({ hafta: "2026-12-07", grup: 1 });
    expect(await matchCoffee(db, saat)).toBeNull();
    const john = (await call("P-JOHN", "GET", "/coffee/me")).json();
    expect(john.bu_hafta_eslesti).toBe(true);
    expect(john.eslesmeler).toHaveLength(1);
    const m = john.eslesmeler[0];
    expect(m.uyeler.map((u: { employee_id: string }) => u.employee_id).sort()).toEqual([id.ali, id.john, id.jan].sort());
    expect(m.uyeler[0].employee_id).toBe(id.john);
    expect(m).toMatchObject({ hafta: "2026-12-07", gorustum: false, tamamlandi: false, son_zaman: "2026-12-20T21:00:00.000Z" });
    const b = (await pool.query(`SELECT alici_id, baslik FROM notifications WHERE tur = 'KAHVE' ORDER BY alici_id`)).rows;
    expect(b).toHaveLength(3);
    expect(b.find((x) => x.alici_id === id.ali).baslik).toMatch(/^Bu haftanın kahve grubun: /);
    expect((await call("P-AYSE", "GET", "/coffee/me")).json().eslesmeler).toEqual([]);

    // Üyesi olmayan işaretleyemez.
    expect((await call("P-AYSE", "POST", `/coffee/matches/${m.id}/done`)).statusCode).toBe(404);
    let r = await call("P-JOHN", "POST", `/coffee/matches/${m.id}/done`);
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json()).toMatchObject({ eslesme: { gorustum: true, tamamlandi: false }, sinerji_puani: null });
    r = await call("P-JAN", "POST", `/coffee/matches/${m.id}/done`);
    expect(r.json().sinerji_puani).toBeNull();
    r = await call("P-ALI", "POST", `/coffee/matches/${m.id}/done`);
    expect(r.json()).toMatchObject({ eslesme: { tamamlandi: true }, sinerji_puani: 10 });
    // Yeniden işaretlemek ikinci kupa vermez.
    expect((await call("P-JOHN", "POST", `/coffee/matches/${m.id}/done`)).json().sinerji_puani).toBeNull();
    const k = (await pool.query(`SELECT alan_id, puan, mesaj FROM recognitions WHERE kupa = 'SINERJI' ORDER BY alan_id`)).rows;
    expect(k).toHaveLength(3);
    expect(k.every((x) => x.puan === 10)).toBe(true);
    // Kupa akışı herkese açık: mesaj eşin adını taşımaz.
    expect(new Set(k.map((x) => x.mesaj))).toEqual(new Set(["Kahve Ruleti: yeni bir iş arkadaşınla tanıştın"]));
    expect((await call("P-ALI", "GET", "/coffee/me")).json().sinerji_puani).toBe(10);

    // Süre: eşleşme haftası ve sonraki hafta.
    saat = new Date("2026-12-20T21:00:00Z");
    expect((await call("P-JOHN", "POST", `/coffee/matches/${m.id}/done`)).statusCode).toBe(409);

    // Ayrılmak eşleşmeyi silmez; sonraki haftaya girmez.
    expect((await call("P-JAN", "PUT", "/coffee/optin", { katil: false })).json().katiliyor).toBe(false);
    expect((await call("P-JAN", "GET", "/coffee/me")).json().eslesmeler).toHaveLength(1);
    expect(await matchCoffee(db, saat)).toEqual({ hafta: "2026-12-21", grup: 1 });
    expect((await call("P-JAN", "GET", "/coffee/me")).json().eslesmeler).toHaveLength(1);

    expect((await call("P-ALI", "GET", "/coffee/stats")).statusCode).toBe(403);
    const st = (await call("P-IK", "GET", "/coffee/stats")).json();
    expect(st).toEqual({
      katilimci: 2,
      haftalar: [
        { hafta: "2026-12-21", katilimci: 2, eslesme: 1, tamamlanan: 0 },
        { hafta: "2026-12-07", katilimci: 3, eslesme: 1, tamamlanan: 1 },
      ],
    });
    saat = new Date("2026-12-09T10:00:00Z");
  });

  it("Demo Day: aday gösterme, sahne, oylama, teşekkür ve sonuç", async () => {
    // Geçen haftanın (30 Kasım) en iyisi Jan.
    await pool.query(
      `INSERT INTO achievement_awards (tur, donem, employee_id, bp, tutar, calisma_turu) VALUES ('HAFTANIN_MVP', '2026-11-30', $1, 120, 100, 'SERBEST')`,
      [id.jan],
    );
    let d = (await call("P-AYSE", "GET", "/demo-day")).json();
    expect(d).toMatchObject({
      hafta: "2026-12-07",
      durum: "ONERI",
      baslangic: "2026-12-11T14:00:00.000Z",
      adaylar: [],
      tesekkur: [{ calisan: { employee_id: id.jan }, metin: null }],
      tesekkur_yazabilir: false,
      yonetebilir: false,
      onceki_hafta: "2026-11-30",
      sonraki_hafta: null,
    });
    expect((await call("P-AYSE", "GET", "/demo-day?hafta=2026-12-08")).statusCode).toBe(400);

    const ekle = (kim: string, sahip: string, baslik: string) => call(kim, "POST", "/demo-day/entries", { sahip_id: sahip, baslik, aciklama: "Kısa açıklama" });
    expect((await ekle("P-AYSE", id.john, "Fatura PDF şablonu")).statusCode).toBe(201);
    expect((await ekle("P-AYSE", id.ali, "Mesai raporu")).statusCode).toBe(201);
    expect((await ekle("P-AYSE", id.jan, "Tasarım sistemi")).statusCode).toBe(201);
    expect((await ekle("P-AYSE", id.ayse, "Dördüncü")).json().hata).toBe("Bu hafta en fazla 3 iş aday gösterebilirsin");
    expect((await ekle("P-JOHN", id.giden, "Ayrılanın işi")).statusCode).toBe(404);
    const bag = await call("P-JOHN", "POST", "/demo-day/entries", { sahip_id: id.john, baslik: "Kendi işim", baglanti: "http://ornek.test" });
    expect(bag.statusCode).toBe(400);
    d = (await call("P-JOHN", "POST", "/demo-day/entries", { sahip_id: id.john, baslik: "Kendi işim", baglanti: "https://ornek.test/demo" })).json();
    expect(d.adaylar).toHaveLength(4);
    expect(d.adaylar.every((a: { oy: unknown; sira: unknown }) => a.oy === null && a.sira === null)).toBe(true);
    const aday = (baslik: string) => d.adaylar.find((a: { baslik: string }) => a.baslik === baslik).id as string;
    const [fatura, rapor, tasarim, kendi] = ["Fatura PDF şablonu", "Mesai raporu", "Tasarım sistemi", "Kendi işim"].map(aday) as [string, string, string, string];

    // Adayı gösteren ya da İK geri çeker.
    expect((await call("P-JAN", "DELETE", `/demo-day/entries/${kendi}`)).statusCode).toBe(403);
    expect((await call("P-JOHN", "DELETE", `/demo-day/entries/${kendi}`)).json().adaylar).toHaveLength(3);
    // Sunum gönüllü: işin sahibi de geri çekebilir.
    const ek = (await ekle("P-ALI", id.jan, "Jan'ın ek işi")).json().adaylar.find((a: { baslik: string }) => a.baslik === "Jan'ın ek işi").id as string;
    expect((await call("P-JAN", "DELETE", `/demo-day/entries/${ek}`)).json().adaylar).toHaveLength(3);

    // Sahne: yalnızca İK; dolu sıraya alınan öncekini adaya döndürür; sahibine bir kez bildirim.
    expect((await call("P-AYSE", "PUT", `/demo-day/entries/${fatura}/stage`, { sira: 1 })).statusCode).toBe(403);
    await call("P-IK", "PUT", `/demo-day/entries/${rapor}/stage`, { sira: 1 });
    d = (await call("P-IK", "PUT", `/demo-day/entries/${fatura}/stage`, { sira: 1 })).json();
    expect(d.yonetebilir).toBe(true);
    expect(d.adaylar.map((a: { id: string; sira: number | null }) => [a.id, a.sira])).toEqual([
      [fatura, 1],
      [rapor, null],
      [tasarim, null],
    ]);
    await call("P-IK", "PUT", `/demo-day/entries/${rapor}/stage`, { sira: 2 });
    await call("P-IK", "PUT", `/demo-day/entries/${tasarim}/stage`, { sira: 3 });
    await call("P-IK", "PUT", `/demo-day/entries/${tasarim}/stage`, { sira: null });
    await call("P-IK", "PUT", `/demo-day/entries/${tasarim}/stage`, { sira: 3 });
    const bild = (await pool.query(`SELECT alici_id, baslik, govde FROM notifications WHERE tur = 'DEMO_DAY' ORDER BY baslik`)).rows;
    expect(bild.map((x) => x.alici_id).sort()).toEqual([id.ali, id.john, id.jan].sort());
    expect(bild.find((x) => x.alici_id === id.ali)).toMatchObject({
      baslik: "Demo Day'de sunuyorsun: Mesai raporu",
      govde: "Cuma 17:00 İstanbul (senin saatinle Cuma 17:00), 3 dakikalık sunum. Oturum bağlantısı Demo Day ekranında.",
    });
    expect((await call("P-AYSE", "PUT", "/demo-day/vote", { entry_id: fatura })).statusCode).toBe(409);

    // Oturum bağlantısı İK'da; teşekkür notu geçen haftanın en iyisinde.
    expect((await call("P-ALI", "PUT", "/demo-day/session", { hafta: "2026-12-07", canli_baglanti: "https://meet.test/demo", kayit_baglanti: null })).statusCode).toBe(403);
    expect((await call("P-IK", "PUT", "/demo-day/session", { hafta: "2026-12-07", canli_baglanti: "https://meet.test/demo", kayit_baglanti: null })).json().canli_baglanti).toBe(
      "https://meet.test/demo",
    );
    expect((await call("P-AYSE", "PUT", "/demo-day/thanks", { metin: "Teşekkürler" })).statusCode).toBe(403);
    const jan = (await call("P-JAN", "PUT", "/demo-day/thanks", { metin: "Berlin ekibine ve John'a teşekkürler" })).json();
    expect(jan.tesekkur).toEqual([{ calisan: { employee_id: id.jan, ad_soyad: "Jan", sehir: "Berlin" }, metin: "Berlin ekibine ve John'a teşekkürler" }]);
    expect(jan.tesekkur_yazabilir).toBe(true);

    // Cuma 17:00: sahne kilitlenir, oylama açılır.
    saat = new Date("2026-12-11T14:00:00Z");
    expect((await ekle("P-ALI", id.ali, "Geç kalan")).json().hata).toBe("Demo Day oturumu başladı; aday gösterme kapandı");
    expect((await call("P-IK", "PUT", `/demo-day/entries/${tasarim}/stage`, { sira: null })).statusCode).toBe(409);
    expect((await call("P-JOHN", "PUT", "/demo-day/vote", { entry_id: fatura })).json().hata).toBe("Kendi işine oy veremezsin");
    expect((await call("P-JOHN", "PUT", "/demo-day/vote", { entry_id: randomUUID() })).statusCode).toBe(404);
    await call("P-AYSE", "PUT", "/demo-day/vote", { entry_id: fatura });
    await call("P-ALI", "PUT", "/demo-day/vote", { entry_id: tasarim });
    await call("P-ALI", "PUT", "/demo-day/vote", { entry_id: fatura });
    await call("P-JAN", "PUT", "/demo-day/vote", { entry_id: rapor });
    d = (await call("P-JOHN", "PUT", "/demo-day/vote", { entry_id: tasarim })).json();
    expect(d.durum).toBe("OYLAMA");
    expect(d.oyum).toBe(tasarim);
    expect(Object.fromEntries(d.adaylar.map((a: { id: string; oy: number }) => [a.id, a.oy]))).toEqual({ [fatura]: 2, [rapor]: 1, [tasarim]: 1 });
    expect(d.kazananlar).toEqual([]);

    // Pazar bitince oylama kapanır; en çok oyu alan kazanır.
    saat = new Date("2026-12-13T21:00:00Z");
    expect((await call("P-AYSE", "PUT", "/demo-day/vote", { entry_id: rapor })).statusCode).toBe(409);
    const yeni = (await call("P-AYSE", "GET", "/demo-day")).json();
    expect(yeni).toMatchObject({ hafta: "2026-12-14", durum: "ONERI", adaylar: [], tesekkur: [] });
    d = (await call("P-AYSE", "GET", "/demo-day?hafta=2026-12-07")).json();
    expect(d).toMatchObject({ durum: "KAPANDI", kazananlar: [fatura], oyum: fatura, sonraki_hafta: "2026-12-14", tesekkur_yazabilir: false });
    expect((await call("P-JAN", "PUT", "/demo-day/thanks", { metin: "Geç teşekkür" })).statusCode).toBe(403);
  });

  it("görüşmeyen tek kişi ayrılınca günlük iş eşleşmeyi tamamlar; eşleşmeleri İK göremez", async () => {
    const hafta = "2026-12-14";
    await pool.query(`INSERT INTO coffee_rounds (hafta, katilimci) VALUES ($1, 3) ON CONFLICT DO NOTHING`, [hafta]);
    const { rows: [{ id: m }] } = await pool.query(`INSERT INTO coffee_matches (hafta) VALUES ($1) RETURNING id`, [hafta]);
    await pool.query(
      `INSERT INTO coffee_members (match_id, hafta, employee_id, gorustuk) VALUES ($1, $2, $3, now()), ($1, $2, $4, now()), ($1, $2, $5, NULL)`,
      [m, hafta, id.ali, id.ayse, id.jan],
    );
    const an = new Date("2026-12-16T09:00:00Z");
    expect(await sweepCoffee(db, an)).toBe(0); // Jan henüz görüşmedi
    await pool.query(`UPDATE employees SET aktif = false WHERE id = $1`, [id.jan]);
    try {
      expect(await sweepCoffee(db, an)).toBe(1);
      expect(await sweepCoffee(db, an)).toBe(0);
      const { rows } = await pool.query(`SELECT alan_id FROM recognitions WHERE kaynak = $1 ORDER BY alan_id`, [`kahve:${m}`]);
      expect(rows.map((r) => r.alan_id).sort()).toEqual([id.ali, id.ayse].sort());
    } finally {
      await pool.query(`UPDATE employees SET aktif = true WHERE id = $1`, [id.jan]);
    }
    const ikGorur = await withViewer(db, { employeeId: id.ik, ik: true }, async (v) => (await v.execute(sql`SELECT count(*)::int AS n FROM coffee_members`)).rows[0]);
    expect(ikGorur).toEqual({ n: 0 });
    const aliGorur = await withViewer(db, { employeeId: id.ali, ik: false }, async (v) => (await v.execute(sql`SELECT count(*)::int AS n FROM coffee_members WHERE match_id = ${m}`)).rows[0]);
    expect(aliGorur).toEqual({ n: 1 });
  });
});
