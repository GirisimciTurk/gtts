/**
 * Dış pazarlamacı, 3. aşama (0058_pazarlama_tahsilat.sql, kullanıcı kararı 9 Aralık 2026): muhasebe onaylı satışa
 * tahsilat girer; komisyon = tahsilat × kilitli oran, tahsil günü hakedişe KOMISYON kalemi olarak girer ve pazarlamacının
 * hakedişi hizmet bedelidir (fatura). Ödenen tahsilat silinmez, tahsilatı olan satış iptal edilmez. Pazarlamacı Başarı
 * Puanı ödülü almaz.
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

describe.skipIf(!url)("Dış pazarlamacı: tahsilat, komisyon ve hakediş", () => {
  let pool: pg.Pool;
  let appPool: pg.Pool;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let auth: TestAuth;
  const id = { pelin: randomUUID(), ayse: randomUUID(), mert: randomUUID() };
  const birim = { sirket: randomUUID(), web: randomUUID() };
  const bugun = new Date().toISOString().slice(0, 10);
  const ay = bugun.slice(0, 7);
  let satis = "";
  let bekleyen = "";
  let t1 = "";
  let t2 = "";

  const call = async (kim: string, method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE", path: string, payload?: unknown) =>
    app.inject({
      method,
      url: `/api/v1${path}`,
      headers: { authorization: `Bearer ${await auth.userToken(kim)}` },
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
    await pool.query(
      `INSERT INTO employees (id, crm_personel_id, ad_soyad, eposta, sehir, saat_dilimi, calisma_turu, mesai_baslangic, mesai_bitis, aktif, ise_giris) VALUES
         ($1, 'P-PELIN', 'Pelin Genel', 'pelin@firma.test', 'İstanbul', 'Europe/Istanbul', 'TAM_ZAMANLI', '09:00', '18:00', true, '2020-01-06'),
         ($2, 'P-AYSE', 'Ayşe Web', 'ayse@firma.test', 'Ankara', 'Europe/Istanbul', 'TAM_ZAMANLI', '09:00', '18:00', true, '2020-01-06'),
         ($3, 'P-MERT', 'Mert Satış', 'mert@disari.test', 'İzmir', 'Europe/Istanbul', 'PAZARLAMACI', NULL, NULL, true, '2026-01-05')`,
      [id.pelin, id.ayse, id.mert],
    );
    await pool.query(
      `INSERT INTO org_units (id, crm_birim_id, ad, tur, ust_birim_id, yonetici_id) VALUES
         ($1, 'B-SIRKET', 'Şirket', 'SIRKET', NULL, $3), ($2, 'B-WEB', 'Web Ekibi', 'EKIP', $1, $4)`,
      [birim.sirket, birim.web, id.pelin, id.ayse],
    );
    for (const k of ["ayse", "mert"] as const) {
      await pool.query(`INSERT INTO unit_memberships (employee_id, unit_id, baslangic) VALUES ($1, $2, '2020-01-06')`, [id[k], birim.web]);
    }
    auth = await createTestAuth();
    app = await buildApp(createDb(appPool), { logger: false }, { userAuth: auth.userAuth, agentAuth: auth.agentAuth });
    const web = (await call("P-PELIN", "POST", "/marketing/offerings", { ad: "Kurumsal web sitesi", komisyon_orani: 12, birim_id: birim.web })).json().id;
    await call("P-PELIN", "PUT", `/marketing/marketers/${id.mert}/offerings`, { is_idleri: [web] });
    const musteri = (await call("P-MERT", "POST", "/marketing/me/customers", { unvan: "ABC Yazılım" })).json().id;
    satis = (await call("P-MERT", "POST", "/marketing/me/sales", { musteri_id: musteri, is_id: web, tutar: 120000, para_birimi: "TRY" })).json().id;
    expect((await call("P-PELIN", "POST", `/marketing/sales/${satis}/approve`, {})).statusCode).toBe(200);
    bekleyen = (await call("P-MERT", "POST", "/marketing/me/sales", { musteri_id: musteri, is_id: web, tutar: 5000, para_birimi: "TRY" })).json().id;
    await pool.query(`DELETE FROM notifications`);
  });

  afterAll(async () => {
    await app?.close();
    await appPool?.end();
    await pool?.end();
  });

  it("tahsilatı yalnızca muhasebe, yalnızca onaylı satışa girer; toplam bedeli aşmaz; komisyon kilitli orandan doğar", async () => {
    const yetkisiz = await call("P-AYSE", "POST", `/marketing/sales/${satis}/collections`, { tutar: 1000, tahsil_tarihi: bugun });
    expect(yetkisiz.statusCode).toBe(403);
    expect(yetkisiz.json().hata).toBe("Tahsilatı yalnızca muhasebe girer");
    expect((await call("P-PELIN", "POST", `/marketing/sales/${bekleyen}/collections`, { tutar: 1000, tahsil_tarihi: bugun })).json().hata).toBe(
      "Yalnızca onaylanmış satışa tahsilat girilir",
    );
    expect((await call("P-PELIN", "POST", `/marketing/sales/${satis}/collections`, { tutar: 1000, tahsil_tarihi: "2099-01-01" })).json().hata).toBe(
      "Tahsil tarihi ileri bir gün olamaz",
    );

    const r = await call("P-PELIN", "POST", `/marketing/sales/${satis}/collections`, { tutar: 40000, tahsil_tarihi: bugun, aciklama: "Havale, ilk taksit" });
    expect(r.statusCode, r.body).toBe(201);
    expect(r.json()).toMatchObject({ tahsil_edilen: 40000, komisyon: 4800 });
    t1 = r.json().tahsilatlar[0].id;
    expect(r.json().tahsilatlar[0]).toMatchObject({ tutar: 40000, para_birimi: "TRY", komisyon: 4800, odendi: false, aciklama: "Havale, ilk taksit" });
    const asar = await call("P-PELIN", "POST", `/marketing/sales/${satis}/collections`, { tutar: 90000, tahsil_tarihi: bugun });
    expect(asar.statusCode).toBe(409);
    expect(asar.json().hata).toBe("Tahsilatlar toplamı satış bedelini aşamaz");
    const ikinci = await call("P-PELIN", "POST", `/marketing/sales/${satis}/collections`, { tutar: 80000, tahsil_tarihi: bugun });
    t2 = ikinci.json().tahsilatlar[1].id;
    expect(ikinci.json()).toMatchObject({ tahsil_edilen: 120000, komisyon: 14400 });

    const bildirim = (await pool.query(`SELECT baslik, govde FROM notifications WHERE alici_id = $1 ORDER BY sira`, [id.mert])).rows;
    expect(bildirim[0]).toEqual({
      baslik: "Tahsilat girildi",
      govde: "ABC Yazılım — Kurumsal web sitesi: 40.000 TRY tahsil edildi, komisyonun 4.800 TRY. Ay sonunda hakedişine girer.",
    });
    const benim = (await call("P-MERT", "GET", "/marketing/me/sales")).json().satislar.find((s: { id: string }) => s.id === satis);
    expect(benim).toMatchObject({ tahsil_edilen: 120000, komisyon: 14400 });
    expect(benim.tahsilatlar[0]).not.toHaveProperty("aciklama");

    const iptal = await call("P-PELIN", "POST", `/marketing/sales/${satis}/cancel`, { not: "Vazgeçti" });
    expect(iptal.statusCode).toBe(409);
    expect(iptal.json().hata).toBe("Tahsilatı olan satış iptal edilmez");
  });

  it("komisyon hakedişe KOMISYON kalemi olarak girer; pazarlamacının hakedişi hizmet bedelidir, profil ve vergi kaydı ister", async () => {
    const kalemler = (await call("P-MERT", "GET", "/me/payouts")).json().bekleyen.kalemler;
    expect(kalemler).toHaveLength(2);
    expect(kalemler).toEqual(expect.arrayContaining([
      expect.objectContaining({ kalem: "KOMISYON", kaynak_id: t1, gun: bugun, aciklama: "ABC Yazılım — Kurumsal web sitesi", miktar: 40000, birim_tutar: 0.12, tutar: 4800, para_birimi: "TRY" }),
      expect.objectContaining({ kalem: "KOMISYON", kaynak_id: t2, tutar: 9600 }),
    ]));
    const onizle = async () =>
      ((await call("P-PELIN", "GET", `/payouts/preview?ay=${ay}&kur_eur=0.9&kur_try=40`)).json().hakedisler as { calisan: { employee_id: string } }[]).find(
        (h) => h.calisan.employee_id === id.mert,
      );
    expect(await onizle()).toMatchObject({ calisma_turu: "PAZARLAMACI", odeme_turu: "HIZMET_BEDELI", durum: "BEKLETILDI", bekletme_nedeni: "ODEME_PROFILI_YOK" });
    const saatli = await call("P-PELIN", "PUT", `/payment-profiles/${id.mert}`, { ulke: "TR", para_birimi: "TRY", saatlik_ucret: 10, belge_turu: "E_SMM" });
    expect(saatli.json().hata).toBe("Pazarlamacının saatlik ücreti olmaz; komisyon alır");
    const p = await call("P-PELIN", "PUT", `/payment-profiles/${id.mert}`, { ulke: "TR", para_birimi: "TRY", belge_turu: "E_SMM", vergi_kaydi_dogrulandi: true });
    expect(p.statusCode, p.body).toBe(200);
    expect(await onizle()).toMatchObject({ durum: "ODENECEK", para_birimi: "TRY", toplam: 14400, belge_turu: "E_SMM" });
  });

  it("hakedişte ödenen tahsilat silinmez; ödenmemiş yanlış tahsilat silinir", async () => {
    // Geçmiş bir ayda kesinleşmiş hakediş: t1'in komisyonu ödendi.
    await pool.query(`INSERT INTO payout_runs (ay, kur_eur, kur_try, kesinlestiren_id) VALUES ('2026-01-01', 0.9, 40, $1)`, [id.pelin]);
    const { rows } = await pool.query(
      `INSERT INTO payouts (ay, employee_id, calisma_turu, odeme_turu, para_birimi, toplam, durum)
       VALUES ('2026-01-01', $1, 'PAZARLAMACI', 'HIZMET_BEDELI', 'TRY', 4800, 'ODENECEK') RETURNING id`,
      [id.mert],
    );
    await pool.query(
      `INSERT INTO payout_lines (payout_id, employee_id, kalem, kaynak_id, gun, miktar, birim_tutar, tutar, para_birimi, odeme_tutari, bekletildi)
       VALUES ($1, $2, 'KOMISYON', $3, $4, 40000, 0.12, 4800, 'TRY', 4800, false)`,
      [rows[0].id, id.mert, t1, bugun],
    );
    const s = (await call("P-PELIN", "GET", `/marketing/sales?durum=ONAYLANDI`)).json().satislar[0];
    expect(s.tahsilatlar.map((t: { odendi: boolean }) => t.odendi)).toEqual([true, false]);
    const sil = await call("P-PELIN", "DELETE", `/marketing/collections/${t1}`);
    expect(sil.statusCode).toBe(409);
    expect(sil.json().hata).toBe("Hakedişte ödenen tahsilat silinmez");
    expect((await call("P-AYSE", "DELETE", `/marketing/collections/${t2}`)).statusCode).toBe(403);
    const ok = await call("P-PELIN", "DELETE", `/marketing/collections/${t2}`);
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json()).toMatchObject({ tahsil_edilen: 40000, komisyon: 4800 });
    expect((await call("P-PELIN", "DELETE", `/marketing/collections/${t2}`)).statusCode).toBe(404);
    expect((await call("P-MERT", "GET", "/me/payouts")).json().bekleyen.kalemler).toEqual([]);
  });

  it("pazarlamacı Başarı Puanı ödülü almaz (türü sonradan çevrilen kişinin dönemde kalan kalemleri ödül üretmez)", async () => {
    await pool.query(`INSERT INTO achievement_entries (employee_id, gun, tur, miktar, bp, kaynak_id) VALUES ($1, '2026-11-30', 'KUPA', 1, 5000, $2)`, [id.mert, randomUUID()]);
    expect(await finalizeAchievements(createDb(appPool), "2026-11-30")).toEqual({ gun: 1, odul: 0 });
    expect((await pool.query(`SELECT count(*)::int AS n FROM achievement_awards`)).rows[0].n).toBe(0);
  });
});
