/**
 * SynergyHub 5. aşama (0051_basari_puani.sql): Birleşik Başarı Puanı kalemleri, Günün Yıldızı, Haftanın En
 * İyisi ve aylık kademe. Kasım 2026'nın son haftası kesinleştirilir: 23–29 Kasım haftası, ay sonu 30 Kasım.
 * TEST_DATABASE_URL tanımlı değilse atlanır; veritabanı sıfırlanır.
 */
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { CompanyPool, createDb } from "../src/db/client.js";
import { migrate } from "../src/db/migrate.js";
import { finalizeAchievements } from "../src/achievements.js";
import { appRolePool } from "./helpers/app-role.js";
import { createTestAuth, type TestAuth } from "./helpers/auth.js";

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)("Başarı Puanı, Günün Yıldızı, Haftanın En İyisi ve aylık kademe (SynergyHub 5. aşama)", () => {
  let pool: pg.Pool;
  let appPool: pg.Pool;
  let db: ReturnType<typeof createDb>;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let auth: TestAuth;
  const id = { ali: randomUUID(), ayse: randomUUID(), john: randomUUID(), muh: randomUUID() };

  const call = async (kim: string, path: string, claims: Record<string, unknown> = {}) =>
    app.inject({ method: "GET", url: `/api/v1${path}`, headers: { authorization: `Bearer ${await auth.userToken(kim, claims)}` } });
  const ozet = (kim: string, gun: string, saat: number) =>
    pool.query(`INSERT INTO daily_summaries (employee_id, is_gunu, net_calisma_sn) VALUES ($1, $2, $3)`, [kim, gun, saat * 3600]);
  const kupa = (alan: string, zaman: string, tur = "SORUN_COZME", ek: { gizli?: boolean } = {}) =>
    pool.query(
      `INSERT INTO recognitions (id, alan_id, veren_id, kupa, puan, mesaj, hafta, kaynak, zaman, gizlenme, gizleyen, gizleme_gerekcesi)
       VALUES ($1, $2, $3, $4, 10, 'Teşekkürler, çok yardımcı oldun', date_trunc('week', $5::timestamptz)::date, $6, $5::timestamptz,
               $7::timestamptz, $8, $9)`,
      [
        randomUUID(), alan, tur === "BILGELIK" ? null : id.muh, tur, zaman, tur === "BILGELIK" ? `answer:${randomUUID()}` : null,
        ek.gizli ? zaman : null, ek.gizli ? id.muh : null, ek.gizli ? "Uygunsuz" : null,
      ],
    );
  const kart = async (atanan: string, baslik: string, sp: number, tamamlanma: string) => {
    const t = randomUUID();
    await pool.query(
      `INSERT INTO tasks (id, atanan_id, olusturan_id, baslik, durum, tamamlanma_zamani, story_point) VALUES ($1, $2, $3, $4, 'TAMAMLANDI', $5, $6)`,
      [t, atanan, id.ali === atanan ? id.ayse : id.ali, baslik, tamamlanma, sp],
    );
    // Serbest uzmanın kartı onaylanan teslimle sayılır.
    if (atanan === id.john) {
      await pool.query(
        `INSERT INTO work_declarations (id, employee_id, task_id, hafta, dakika, teslim, ip_devri_surum, ip_devri_zamani, story_point, durum,
                                        gonderme_zamani, karar_veren_id, karar_zamani)
         VALUES ($1, $2, $3, date_trunc('week', $4::timestamptz AT TIME ZONE 'America/New_York')::date - 7, 0, true, 'v1', $4, $5, 'ONAYLANDI', $4, $6, $4)`,
        [randomUUID(), atanan, t, tamamlanma, sp, id.ali],
      );
    }
    return t;
  };
  const oduller = async () =>
    (await pool.query(`SELECT tur, donem::text, employee_id, bp, katki, kademe, tutar::float8 AS tutar, calisma_turu, izin_gun, egitim_butcesi
                       FROM achievement_awards ORDER BY donem, tur, employee_id`)).rows;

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
         ($1, 'P-ALI', 'Ali', 'ali@firma.test', 'İstanbul', 'Europe/Istanbul', 'TAM_ZAMANLI', true, '2020-01-06'),
         ($2, 'P-AYSE', 'Ayşe', 'ayse@firma.test', 'Ankara', 'Europe/Istanbul', 'TAM_ZAMANLI', true, '2020-01-06'),
         ($3, 'P-JOHN', 'John', 'john@firma.test', 'Boston', 'America/New_York', 'SERBEST', true, '2020-01-06'),
         ($4, 'P-MUH', 'Muhasebe', 'muh@firma.test', 'İstanbul', 'Europe/Istanbul', 'TAM_ZAMANLI', true, '2020-01-06')`,
      [id.ali, id.ayse, id.john, id.muh],
    );
    auth = await createTestAuth();
    app = await buildApp(db, { logger: false }, { userAuth: auth.userAuth, agentAuth: auth.agentAuth });
  });

  afterAll(async () => {
    await app?.close();
    await appPool?.end();
    await pool?.end();
  });

  it("kalemler gün kesinleşince deftere yazılır; Günün Yıldızı saat hariç katkıyla seçilir; ilk çalıştırma geçmişe dönmez", async () => {
    // 22 Kasım (pazar): ilk kesinleştirme 23'ünden başladığı için hiç sayılmaz.
    await ozet(id.ali, "2026-11-22", 9);
    // 23 Kasım: Ali 9 saat (18) + Bilgelik (40) = 58, katkı 40. Ayşe 8 saat (16) + kupa (3) = 19.
    // John (Boston) 5 SP'lik kartı yerel 23 Kasım 20:00'de bitirir (UTC 24'ü): 50, katkı 50 → yıldız John.
    await ozet(id.ali, "2026-11-23", 9);
    await ozet(id.ayse, "2026-11-23", 8);
    await kupa(id.ayse, "2026-11-23T10:00:00+03:00");
    await kupa(id.ali, "2026-11-23T11:00:00+03:00", "BILGELIK");
    await kupa(id.ali, "2026-11-23T12:00:00+03:00", "KRIZ", { gizli: true });
    const odeme = await kart(id.john, "Ödeme entegrasyonu", 5, "2026-11-23T20:00:00-05:00");

    expect(await finalizeAchievements(db, "2026-11-23")).toEqual({ gun: 1, odul: 1 });
    const kalemler = (await pool.query(`SELECT employee_id, gun::text, tur, miktar, bp FROM achievement_entries ORDER BY bp`)).rows;
    expect(kalemler).toEqual(
      expect.arrayContaining([
        { employee_id: id.ayse, gun: "2026-11-23", tur: "KUPA", miktar: 1, bp: 3 },
        { employee_id: id.ayse, gun: "2026-11-23", tur: "MESAI", miktar: 480, bp: 16 },
        { employee_id: id.ali, gun: "2026-11-23", tur: "MESAI", miktar: 540, bp: 18 },
        { employee_id: id.ali, gun: "2026-11-23", tur: "BILGELIK", miktar: 1, bp: 40 },
        { employee_id: id.john, gun: "2026-11-23", tur: "KART", miktar: 5, bp: 50 },
      ]),
    );
    // Gizlenen kupa ve 22 Kasım sayılmaz.
    expect(kalemler).toHaveLength(5);
    expect(await oduller()).toEqual([
      { tur: "GUNUN_YILDIZI", donem: "2026-11-23", employee_id: id.john, bp: 50, katki: 50, kademe: null, tutar: 25, calisma_turu: "SERBEST", izin_gun: 0, egitim_butcesi: false },
    ]);
    const [b] = (await pool.query(`SELECT baslik, govde, baglanti FROM notifications WHERE alici_id = $1 AND tur = 'BASARI'`, [id.john])).rows;
    expect(b).toEqual({
      baslik: "Günün Yıldızı sensin: 2026-11-23",
      govde: "Katkı puanın 50 BP (toplam 50 BP). 25 USD başarıya bağlı ek hizmet bedeli (faturana eklenir).",
      baglanti: { ekran: "basari", ay: "2026-11" },
    });
    // Aynı gün yeniden kesinleşmez.
    expect(await finalizeAchievements(db, "2026-11-23")).toEqual({ gun: 0, odul: 0 });

    // Kart yeniden açılıp başka gün kapanırsa yeniden sayılmaz.
    await pool.query(`UPDATE tasks SET durum = 'ACIK' WHERE id = $1`, [odeme]);
    await pool.query(`UPDATE tasks SET durum = 'TAMAMLANDI', tamamlanma_zamani = '2026-11-25T10:00:00-05:00' WHERE id = $1`, [odeme]);
  });

  it("hafta sonunda Haftanın En İyisi, ay sonunda kademe; eşitlikte hepsi kazanır; tam zamanlının izni bakiyesine eklenir", async () => {
    // 24 Kasım: Ali ve Ayşe 8 saat + birer kupa: katkı ve toplam eşit → ikisi de yıldız.
    await ozet(id.ali, "2026-11-24", 8);
    await ozet(id.ayse, "2026-11-24", 8);
    await kupa(id.ali, "2026-11-24T09:00:00+03:00");
    await kupa(id.ayse, "2026-11-24T09:30:00+03:00");
    // 25 Kasım: John'un 10 saatlik beyanı onaylanır (20 BP); yalnız saat: kimse yıldız olmaz.
    const t = await kart(id.john, "Rapor ekranı", 3, "2026-11-20T10:00:00-05:00");
    await pool.query(`UPDATE tasks SET durum = 'ACIK' WHERE id = $1`, [t]);
    await pool.query(
      `INSERT INTO work_declarations (id, employee_id, task_id, hafta, dakika, durum, gonderme_zamani, karar_veren_id, karar_zamani)
       VALUES ($1, $2, $3, '2026-11-16', 600, 'ONAYLANDI', '2026-11-23T09:00:00-05:00', $4, '2026-11-25T15:00:00-05:00')`,
      [randomUUID(), id.john, t, id.ali],
    );
    // 27 Kasım: Ayşe 7 × 13 SP = 910. 28 Kasım: John 9 × 13 SP = 1170.
    for (let i = 0; i < 7; i++) await kart(id.ayse, `Modül ${i}`, 13, "2026-11-27T15:00:00+03:00");
    for (let i = 0; i < 9; i++) await kart(id.john, `Servis ${i}`, 13, "2026-11-28T15:00:00-05:00");

    expect(await finalizeAchievements(db, "2026-11-30")).toEqual({ gun: 7, odul: 7 });
    const o = await oduller();
    const ozetle = (x: Record<string, unknown>) => [x.tur, x.donem, x.employee_id, x.bp, x.tutar];
    expect(o.map(ozetle)).toEqual([
      ["GUNUN_YILDIZI", "2026-11-23", id.john, 50, 25],
      ["HAFTANIN_MVP", "2026-11-23", id.john, 1240, 100],
      ["GUNUN_YILDIZI", "2026-11-24", id.ali, 19, 25],
      ["GUNUN_YILDIZI", "2026-11-24", id.ayse, 19, 25],
      ["GUNUN_YILDIZI", "2026-11-27", id.ayse, 910, 25],
      ["GUNUN_YILDIZI", "2026-11-28", id.john, 1170, 25],
      ["AYLIK_KADEME", "2026-11-01", id.ayse, 948, 350],
      ["AYLIK_KADEME", "2026-11-01", id.john, 1240, 750],
    ].sort((a, b) => String(a[1]).localeCompare(String(b[1])) || String(a[0]).localeCompare(String(b[0])) || String(a[2]).localeCompare(String(b[2]))));
    // Kademe: Ayşe Gümüş (tam zamanlı: +1 gün izin), John Altın (serbest: eğitim bütçesi yok).
    expect(o.find((x) => x.employee_id === id.ayse && x.tur === "AYLIK_KADEME")).toMatchObject({ kademe: "GUMUS", izin_gun: 1, egitim_butcesi: false });
    expect(o.find((x) => x.employee_id === id.john && x.tur === "AYLIK_KADEME")).toMatchObject({ kademe: "ALTIN", izin_gun: 0, egitim_butcesi: false });
    expect((await pool.query(`SELECT hareket, gun::float8 AS gun, gerekce FROM leave_balances WHERE employee_id = $1`, [id.ayse])).rows).toEqual([
      { hareket: "DUZELTME", gun: 1, gerekce: "Başarı Puanı: Gümüş Kademe (2026-11), ücretli izin" },
    ]);
    const [k] = (await pool.query(`SELECT baslik, govde FROM notifications WHERE alici_id = $1 AND anahtar = 'basari:AYLIK_KADEME:2026-11-01'`, [id.ayse])).rows;
    expect(k).toEqual({
      baslik: "2026-11: Gümüş Kademe",
      govde: "Aylık 948 BP. 350 USD performans primi (bordroyla ödenir); ayrıca 1 gün ücretli izin (izin bakiyene eklendi).",
    });
    // 25 Kasım: yalnız saat kalemi (John'un beyanı); yeniden kapanan kart sayılmadı.
    expect((await pool.query(`SELECT employee_id, tur, miktar, bp FROM achievement_entries WHERE gun = '2026-11-25'`)).rows).toEqual([
      { employee_id: id.john, tur: "BEYAN", miktar: 600, bp: 20 },
    ]);
    expect((await pool.query(`SELECT tur, donem::text FROM achievement_periods WHERE tur <> 'GUN' ORDER BY tur`)).rows).toEqual([
      { tur: "AY", donem: "2026-11-01" },
      { tur: "HAFTA", donem: "2026-11-23" },
    ]);
  });

  it("kişinin aylık dökümü, onur listesi ve ödül listesi (İK ve muhasebe)", async () => {
    const me = await call("P-AYSE", "/me/achievements?ay=2026-11");
    expect(me.statusCode, me.body).toBe(200);
    const d = me.json();
    expect(d).toMatchObject({ ay: "2026-11", toplam_bp: 948, kesin_bp: 948, kademe: "GUMUS", sonraki: { kademe: "ALTIN", esik: 1200, kalan: 252 } });
    expect(d.gunler).toEqual([
      { gun: "2026-11-23", bp: 19, katki: 3, kesin: true },
      { gun: "2026-11-24", bp: 19, katki: 3, kesin: true },
      { gun: "2026-11-27", bp: 910, katki: 910, kesin: true },
    ]);
    expect(d.kalemler).toContainEqual({ gun: "2026-11-23", tur: "KUPA", miktar: 1, bp: 3, aciklama: "SORUN_COZME", kesin: true });
    expect(d.kalemler).toContainEqual({ gun: "2026-11-27", tur: "KART", miktar: 13, bp: 130, aciklama: "Modül 0", kesin: true });
    expect(d.oduller.map((o: { tur: string; donem: string; odeme_turu: string }) => [o.tur, o.donem, o.odeme_turu])).toEqual([
      ["GUNUN_YILDIZI", "2026-11-27"],
      ["GUNUN_YILDIZI", "2026-11-24"],
      ["AYLIK_KADEME", "2026-11-01"],
    ].map((x) => [...x, "PERFORMANS_PRIMI"]));

    // Kesinleşmemiş gün anlık hesaplanır.
    await kupa(id.ayse, new Date().toISOString(), "INOVASYON");
    const canli = (await call("P-AYSE", "/me/achievements")).json();
    expect(canli.kalemler).toContainEqual(expect.objectContaining({ tur: "KUPA", bp: 3, aciklama: "INOVASYON", kesin: false }));
    expect(canli.toplam_bp - canli.kesin_bp).toBeGreaterThanOrEqual(3);

    const hall = await call("P-JOHN", "/achievements/hall");
    expect(hall.statusCode, hall.body).toBe(200);
    expect(hall.json()).toMatchObject({ son_gun: "2026-11-30", rozet: { yildiz: null, mvp: "2026-11-23" } });
    expect(hall.json().yildizlar).toHaveLength(5);
    expect(hall.json().mvpler).toEqual([expect.objectContaining({ calisan: { employee_id: id.john, ad_soyad: "John", sehir: "Boston" }, odeme_turu: "SUCCESS_FEE" })]);

    expect((await call("P-AYSE", "/achievements/awards?ay=2026-11")).statusCode).toBe(403);
    const liste = await call("P-MUH", "/achievements/awards?ay=2026-11", { roller: ["MUHASEBE"] });
    expect(liste.statusCode, liste.body).toBe(200);
    expect(liste.json().oduller).toHaveLength(8);
    expect(liste.json().toplam).toBe(5 * 25 + 100 + 350 + 750);
  });
});
