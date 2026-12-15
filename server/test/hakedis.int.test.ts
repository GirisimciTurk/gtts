/**
 * SynergyHub 6. aşama (0052_hakedis.sql): ödeme profili, ay sonu hakedişi ve muhasebe aktarımı. Kasım 2026'nın
 * son günü kesinleştirilir (Başarı Puanı ayı), hakediş kesinleşir: serbest uzmanın onaylı saati, story point
 * primi, kupa ödülü, Açık Görev ödülü ve Günün Yıldızı; tam zamanlının kalemleri bordroya; vergi kaydı
 * doğrulanmayan serbest uzman bekletilir ve kalemleri sonraki aya devreder.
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

describe.skipIf(!url)("Hakediş ve muhasebe aktarımı (SynergyHub 6. aşama)", () => {
  let pool: pg.Pool;
  let appPool: pg.Pool;
  let db: ReturnType<typeof createDb>;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let auth: TestAuth;
  const id = { muh: randomUUID(), ik: randomUUID(), lider: randomUUID(), ayse: randomUUID(), john: randomUUID(), jan: randomUUID() };
  const ROLLER: Record<string, string[]> = { "P-MUH": ["MUHASEBE"], "P-IK": ["IK"] };
  const KUR = { kur_eur: 0.9, kur_try: 40 };

  const call = async (kim: string, method: "GET" | "POST" | "PUT", path: string, payload?: unknown) =>
    app.inject({
      method,
      url: `/api/v1${path}`,
      headers: { authorization: `Bearer ${await auth.userToken(kim, ROLLER[kim] ? { roller: ROLLER[kim] } : {})}` },
      ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
    });
  const kart = async (atanan: string, baslik: string, sp: number | null, tamamlanma: string | null) => {
    const t = randomUUID();
    await pool.query(
      `INSERT INTO tasks (id, atanan_id, olusturan_id, baslik, durum, tamamlanma_zamani, story_point) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [t, atanan, id.lider, baslik, tamamlanma ? "TAMAMLANDI" : "ACIK", tamamlanma, sp],
    );
    return t;
  };
  const beyan = (kim: string, task: string, dakika: number, karar: string, teslim: { sp: number } | null = null) =>
    pool.query(
      `INSERT INTO work_declarations (id, employee_id, task_id, hafta, dakika, teslim, ip_devri_surum, ip_devri_zamani, story_point, durum,
                                      gonderme_zamani, karar_veren_id, karar_zamani)
       VALUES ($1, $2, $3, '2026-11-23', $4, $5, $6, $7, $8, 'ONAYLANDI', '2026-11-29T10:00:00Z', $9, $10)`,
      [randomUUID(), kim, task, dakika, teslim !== null, teslim ? "IPD-2026-12" : null, teslim ? "2026-11-29T10:00:00Z" : null, teslim?.sp ?? null, id.lider, karar],
    );
  const kupa = (alan: string, tur: string, puan: number, zaman: string) =>
    pool.query(
      `INSERT INTO recognitions (id, alan_id, veren_id, kupa, puan, mesaj, hafta, zaman) VALUES ($1, $2, $3, $4, $5, 'Teşekkürler, harikaydın', '2026-11-30', $6)`,
      [randomUUID(), alan, id.lider, tur, puan, zaman],
    );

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
         ($1, 'P-MUH', 'Muhasebe', 'muh@firma.test', 'İstanbul', 'Europe/Istanbul', 'TAM_ZAMANLI', true, '2020-01-06'),
         ($2, 'P-IK', 'İnsan Kaynakları', 'ik@firma.test', 'İstanbul', 'Europe/Istanbul', 'TAM_ZAMANLI', true, '2020-01-06'),
         ($3, 'P-LIDER', 'Leyla Lider', 'lider@firma.test', 'İstanbul', 'Europe/Istanbul', 'TAM_ZAMANLI', true, '2020-01-06'),
         ($4, 'P-AYSE', 'Ayşe', 'ayse@firma.test', 'Ankara', 'Europe/Istanbul', 'TAM_ZAMANLI', true, '2020-01-06'),
         ($5, 'P-JOHN', 'John', 'john@firma.test', 'Boston', 'America/New_York', 'SERBEST', true, '2020-01-06'),
         ($6, 'P-JAN', 'Jan', 'jan@firma.test', 'Berlin', 'Europe/Berlin', 'SERBEST', true, '2020-01-06')`,
      [id.muh, id.ik, id.lider, id.ayse, id.john, id.jan],
    );
    // 30 Kasım (pazartesi, ay sonu). John: 5 SP'lik kartı 10 saatle teslim etti; 150 USD'lik Açık Görevi (3 SP)
    // 4 saatle teslim etti; Kriz Kurtarma kupası (25 puan). Jan: 2 saat beyan, Sorun Çözme kupası (10 puan).
    // Ayşe (tam zamanlı): 2 SP'lik kart, İnovasyon kupası (15 puan).
    const a = await kart(id.john, "Fatura PDF şablonu", 5, "2026-11-30T12:00:00-05:00");
    await beyan(id.john, a, 600, "2026-11-30T12:00:00-05:00", { sp: 5 });
    const c = await kart(id.john, "Ödeme entegrasyonu", 3, "2026-11-30T13:00:00-05:00");
    await pool.query(
      `INSERT INTO bounties (id, baslik, story_point, odul, para_birimi, yayimlayan_id, alan_id, alinma_zamani, task_id)
       VALUES ($1, 'Ödeme entegrasyonu', 3, 150, 'USD', $2, $3, '2026-11-25T10:00:00Z', $4)`,
      [randomUUID(), id.lider, id.john, c],
    );
    await beyan(id.john, c, 240, "2026-11-30T13:00:00-05:00", { sp: 3 });
    await kupa(id.john, "KRIZ", 25, "2026-11-30T10:00:00-05:00");
    const d = await kart(id.jan, "Tasarım taslakları", null, null);
    await beyan(id.jan, d, 120, "2026-11-30T11:00:00+01:00");
    await kupa(id.jan, "SORUN_COZME", 10, "2026-11-30T09:00:00+01:00");
    await kart(id.ayse, "Raporlar", 2, "2026-11-30T15:00:00+03:00");
    await kupa(id.ayse, "INOVASYON", 15, "2026-11-30T16:00:00+03:00");
    auth = await createTestAuth();
    app = await buildApp(db, { logger: false }, { userAuth: auth.userAuth, agentAuth: auth.agentAuth });
  });

  afterAll(async () => {
    await app?.close();
    await appPool?.end();
    await pool?.end();
  });

  it("ödeme profili: yalnızca muhasebe yazar, kendi profilini düzenleyemez; belge türü ülkeye uyar", async () => {
    const john = { ulke: "US", para_birimi: "USD", saatlik_ucret: 40, belge_turu: "W8BEN", vergi_kaydi_dogrulandi: true };
    expect((await call("P-IK", "PUT", `/payment-profiles/${id.john}`, john)).statusCode).toBe(403);
    expect((await call("P-MUH", "PUT", `/payment-profiles/${id.muh}`, { ulke: "TR", para_birimi: "TRY" })).statusCode).toBe(403);
    const yanlis = await call("P-MUH", "PUT", `/payment-profiles/${id.john}`, { ...john, belge_turu: "REVERSE_CHARGE" });
    expect(yanlis.statusCode).toBe(400);
    expect(yanlis.json().hata).toBe("Belge türü ülkeye uygun değil");
    expect((await call("P-MUH", "PUT", `/payment-profiles/${id.ayse}`, { ulke: "TR", para_birimi: "TRY", saatlik_ucret: 10 })).statusCode).toBe(400);

    const r = await call("P-MUH", "PUT", `/payment-profiles/${id.john}`, john);
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json()).toMatchObject({ ulke: "US", para_birimi: "USD", saatlik_ucret: 40, belge_turu: "W8BEN", vergi_kaydi: { dogrulayan: { employee_id: id.muh } } });
    // Jan'ın vergi kaydı henüz doğrulanmadı.
    expect((await call("P-MUH", "PUT", `/payment-profiles/${id.jan}`, { ulke: "DE", para_birimi: "EUR", saatlik_ucret: 50, belge_turu: "REVERSE_CHARGE" })).statusCode).toBe(200);

    const liste = await call("P-IK", "GET", "/payment-profiles");
    expect(liste.statusCode).toBe(200);
    expect(liste.json().kisiler.find((k: { calisan: { employee_id: string } }) => k.calisan.employee_id === id.jan)).toMatchObject({
      calisma_turu: "SERBEST",
      profil: { belge_turu: "REVERSE_CHARGE", vergi_kaydi: null },
    });
    expect((await call("P-AYSE", "GET", "/payment-profiles")).statusCode).toBe(403);
    expect((await pool.query(`SELECT count(*)::int AS n FROM audit_log WHERE islem = 'ODEME_PROFILI'`)).rows[0].n).toBe(2);
  });

  it("ay sonu: Başarı Puanı ayı kesinleşmeden kesinleşmez; kalemler, bekletme ve bildirimler", async () => {
    const once = await call("P-MUH", "GET", `/payouts/preview?ay=2026-11&kur_eur=${KUR.kur_eur}&kur_try=${KUR.kur_try}`);
    expect(once.statusCode, once.body).toBe(200);
    expect(once.json().engel).toBe("Başarı Puanı ayı henüz kesinleşmedi; ayın son günü herkes için kapanınca kesinleşir");
    expect((await call("P-MUH", "POST", "/payouts/runs", { ay: "2026-11", ...KUR })).statusCode).toBe(409);

    expect(await finalizeAchievements(db, "2026-11-30")).toEqual({ gun: 1, odul: 1 });
    const on = (await call("P-MUH", "GET", `/payouts/preview?ay=2026-11&kur_eur=${KUR.kur_eur}&kur_try=${KUR.kur_try}`)).json();
    expect(on.engel).toBeNull();
    expect((await call("P-IK", "GET", `/payouts/preview?ay=2026-11&kur_eur=1&kur_try=1`)).statusCode).toBe(403);

    const r = await call("P-MUH", "POST", "/payouts/runs", { ay: "2026-11", ...KUR });
    expect(r.statusCode, r.body).toBe(201);
    const { run, hakedisler } = r.json();
    expect(run).toMatchObject({ ay: "2026-11", kur_eur: 0.9, kur_try: 40, kesinlestiren: { employee_id: id.muh } });
    const ozet = Object.fromEntries(
      hakedisler.map((h: { crm_personel_id: string; durum: string; para_birimi: string; toplam: number; bekletme_nedeni: string | null }) => [
        h.crm_personel_id,
        [h.durum, h.para_birimi, h.toplam, h.bekletme_nedeni],
      ]),
    );
    // John: 10 sa × 40 + 4 sa × 40 + 8 SP × 5 + 25 puan × 0,50 + 150 Açık Görev + 25 Günün Yıldızı.
    expect(ozet).toEqual({
      "P-JOHN": ["ODENECEK", "USD", 787.5, null],
      "P-JAN": ["BEKLETILDI", "EUR", 104.5, "VERGI_KAYDI_YOK"],
      "P-AYSE": ["BORDRO", "USD", 17.5, null],
    });
    const john = hakedisler.find((h: { crm_personel_id: string }) => h.crm_personel_id === "P-JOHN");
    expect(john.kalemler.map((k: { kalem: string; miktar: number; tutar: number; aciklama: string }) => [k.kalem, k.miktar, k.tutar, k.aciklama]).sort()).toEqual(
      [
        ["ACIK_GOREV", 1, 150, "Ödeme entegrasyonu"],
        ["BASARI_ODULU", 1, 25, "Günün Yıldızı 2026-11-30"],
        ["KUPA", 25, 12.5, "Kriz Kurtarma Kupası"],
        ["SAAT", 10, 400, "Fatura PDF şablonu · 2026-11-23 haftası"],
        ["SAAT", 4, 160, "Ödeme entegrasyonu · 2026-11-23 haftası"],
        ["STORY_POINT", 3, 15, "Ödeme entegrasyonu"],
        ["STORY_POINT", 5, 25, "Fatura PDF şablonu"],
      ].sort(),
    );
    // Jan'ın kupası 5 USD → 4,50 EUR.
    const jan = hakedisler.find((h: { crm_personel_id: string }) => h.crm_personel_id === "P-JAN");
    expect(jan.kalemler.find((k: { kalem: string }) => k.kalem === "KUPA")).toMatchObject({ tutar: 5, para_birimi: "USD", odeme_tutari: 4.5 });

    const b = (await pool.query(`SELECT alici_id, baslik, govde FROM notifications WHERE tur = 'HAKEDIS' ORDER BY baslik`)).rows;
    expect(b).toEqual([
      { alici_id: id.jan, baslik: "Hakedişin bekletildi: 2026-11", govde: "Neden: vergi kaydı doğrulanmadı. Muhasebeyle görüş; kalemlerin sonraki aya devreder." },
      { alici_id: id.john, baslik: "Hakedişin hazır: 2026-11", govde: "Toplam 787,50 USD. W-8BEN ödeme dökümü bu tutarla düzenle; kalemler Hakedişim ekranında." },
    ]);

    // Aynı ay ya da önceki ay yeniden kesinleşmez; bu ay bitmeden kesinleşmez.
    expect((await call("P-MUH", "POST", "/payouts/runs", { ay: "2026-11", ...KUR })).json().hata).toBe("Bu ay ya da sonraki bir ay kesinleşti; hakediş aylar sırasıyla kesinleşir");
    expect((await call("P-MUH", "POST", "/payouts/runs", { ay: "2026-10", ...KUR })).statusCode).toBe(409);
    const buAy = new Date().toISOString().slice(0, 7);
    expect((await call("P-MUH", "POST", "/payouts/runs", { ay: buAy, ...KUR })).json().hata).toBe("Ay bitmeden hakediş kesinleşmez");

    const runs = (await call("P-IK", "GET", "/payouts/runs")).json();
    expect(runs.aylar).toHaveLength(1);
    expect(runs.aylar[0].toplamlar).toEqual([
      { durum: "BEKLETILDI", para_birimi: "EUR", kisi: 1, tutar: 104.5 },
      { durum: "BORDRO", para_birimi: "USD", kisi: 1, tutar: 17.5 },
      { durum: "ODENECEK", para_birimi: "USD", kisi: 1, tutar: 787.5 },
    ]);
  });

  it("bekletilen kalemler devreder; kişi kendi hakedişini görür; muhasebe aktarımı CSV ve Excel", async () => {
    await call("P-MUH", "PUT", `/payment-profiles/${id.jan}`, { ulke: "DE", para_birimi: "EUR", saatlik_ucret: 50, belge_turu: "REVERSE_CHARGE", vergi_kaydi_dogrulandi: true });
    const aralik = (await call("P-MUH", "GET", `/payouts/preview?ay=2026-12&kur_eur=0.95&kur_try=41`)).json();
    expect(aralik.engel).toBe("Ay bitmeden hakediş kesinleşmez");
    // John'un ödenen kalemleri yeniden gelmez; Jan'ın bekletilenleri gelir, artık ödenecek.
    expect(aralik.hakedisler.map((h: { crm_personel_id: string; durum: string; toplam: number }) => [h.crm_personel_id, h.durum, h.toplam])).toEqual([
      ["P-JAN", "ODENECEK", 104.75],
    ]);

    const john = (await call("P-JOHN", "GET", "/me/payouts")).json();
    expect(john).toMatchObject({ calisma_turu: "SERBEST", profil: { belge_turu: "W8BEN" }, bekleyen: { kalemler: [], toplamlar: [] } });
    expect(john.hakedisler).toHaveLength(1);
    expect(john.hakedisler[0]).toMatchObject({ ay: "2026-11", toplam: 787.5, durum: "ODENECEK", kur_eur: 0.9 });
    const jan = (await call("P-JAN", "GET", "/me/payouts")).json();
    expect(jan.bekleyen.toplamlar).toEqual(expect.arrayContaining([{ para_birimi: "EUR", tutar: 100 }, { para_birimi: "USD", tutar: 5 }]));
    expect(jan.bekleyen.kalemler.every((k: { odeme_tutari: unknown }) => k.odeme_tutari === null)).toBe(true);
    expect(jan.hakedisler[0]).toMatchObject({ durum: "BEKLETILDI", bekletme_nedeni: "VERGI_KAYDI_YOK" });

    expect((await call("P-IK", "GET", "/payouts/runs/2026-11/export")).statusCode).toBe(403);
    const k = await call("P-MUH", "GET", "/payouts/runs/2026-11/export?tur=KALEMLER");
    expect(k.statusCode, k.body).toBe(200);
    expect(k.headers["content-type"]).toContain("text/csv");
    const satirlar = k.body.replace(/^﻿/, "").trim().split("\r\n");
    expect(satirlar[0]).toBe("Ay;Personel no;Ad soyad;Şehir;Çalışma türü;Ödeme türü;Ülke;Belge türü;Durum;Kalem;Gün;Açıklama;Miktar;Birim tutar;Para birimi;Tutar;Ödeme para birimi;Ödeme tutarı");
    expect(satirlar).toHaveLength(1 + 7 + 2 + 2);
    expect(satirlar).toContain("2026-11;P-JAN;Jan;Berlin;Serbest uzman;Hizmet bedeli (fatura);DE;AB ters ibraz faturası (Reverse Charge);Bekletildi: vergi kaydı doğrulanmadı;Onaylı saat;2026-11-30;Tasarım taslakları · 2026-11-23 haftası;2,00;50,00;EUR;100,00;EUR;100,00");
    const t = await call("P-MUH", "GET", "/payouts/runs/2026-11/export?tur=TOPLU_ODEME");
    expect(t.body.replace(/^\uFEFF/, "").trim().split("\r\n")).toEqual([
      "Personel no;Ad soyad;Şehir;Ülke;Belge türü;Belge notu;Para birimi;Tutar;Açıklama",
      'P-JOHN;John;Boston;US;W-8BEN ödeme dökümü;"Ödeme dökümü; W-8BEN formu dosyada olmalı";USD;787,50;SynergyHub hakedişi 2026-11',
    ]);
    const x = await call("P-MUH", "GET", "/payouts/runs/2026-11/export?tur=KALEMLER&format=xlsx");
    expect(x.statusCode).toBe(200);
    expect(x.headers["content-type"]).toContain("spreadsheetml");
    expect(x.rawPayload.subarray(0, 2).toString()).toBe("PK");
    expect((await pool.query(`SELECT count(*)::int AS n FROM audit_log WHERE islem = 'HAKEDIS_AKTARIMI'`)).rows[0].n).toBe(3);
    expect((await call("P-MUH", "GET", "/payouts/runs/2026-10")).statusCode).toBe(404);
  });
});
