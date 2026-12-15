/**
 * Yönetim (/manage): genel müdürün her yetkisi, şablonla müdür yardımcısı, kapsam (birim + alt birimler),
 * yetki verme kuralları (yalnızca sahip olunan yetki, kendi kapsamında, kendine değil), kaldırılan yetki,
 * işe alma, mesai ve mola, işten çıkarma, birim yönetimi, GOREV_ATA ile görev atama, günlük mola hakkı.
 * TEST_DATABASE_URL tanımlı değilse atlanır; veritabanı sıfırlanır.
 */
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { CompanyPool, createDb } from "../src/db/client.js";
import { migrate } from "../src/db/migrate.js";
import { breakAllowance } from "../src/compute/break-allowance.js";
import { addDays, businessDayOf, zonedToUtc } from "../src/compute/tz.js";
import { applyPlannedExits } from "../src/jobs/daily-compute.js";
import { createTestAuth, type TestAuth } from "./helpers/auth.js";

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)("Yönetim: personel, birimler, yetkiler", () => {
  let pool: pg.Pool;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let auth: TestAuth;
  const kisiler = ["gm", "yardimci", "lider", "ali", "satisci"] as const;
  type Kisi = (typeof kisiler)[number];
  const id = Object.fromEntries(kisiler.map((k) => [k, randomUUID()])) as Record<Kisi, string>;
  const birim = { sirket: randomUUID(), yazilim: randomUUID(), a: randomUUID(), satis: randomUUID() };
  let sablon: Record<string, string>;

  type Method = "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
  const call = async (kim: Kisi | string, method: Method, path: string, payload?: unknown) =>
    app.inject({
      method,
      url: `/api/v1${path}`,
      headers: { authorization: `Bearer ${await auth.userToken(kim.startsWith("P-") ? kim : `P-${kim.toUpperCase()}`)}` },
      ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
    });

  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: url });
    await admin.connect();
    await admin.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await admin.end();
    await migrate(url!, () => {});
    pool = new CompanyPool({ connectionString: url });
    for (const k of kisiler) {
      await pool.query(
        `INSERT INTO employees (id, crm_personel_id, ad_soyad, eposta, mesai_baslangic, mesai_bitis) VALUES ($1, $2, $3, $4, '09:00', '18:00')`,
        [id[k], `P-${k.toUpperCase()}`, k, `${k}@firma.test`],
      );
    }
    await pool.query(
      `INSERT INTO org_units (id, crm_birim_id, ad, tur, ust_birim_id, yonetici_id) VALUES
         ($1, 'S', 'Şirket', 'SIRKET', NULL, $5), ($2, 'Y', 'Yazılım', 'DEPARTMAN', $1, NULL),
         ($3, 'A', 'Ekip A', 'EKIP', $2, $6), ($4, 'SAT', 'Satış', 'DEPARTMAN', $1, NULL)`,
      [birim.sirket, birim.yazilim, birim.a, birim.satis, id.gm, id.lider],
    );
    const uyelik = [["gm", birim.yazilim], ["yardimci", birim.yazilim], ["lider", birim.a], ["ali", birim.a], ["satisci", birim.satis]] as const;
    for (const [k, u] of uyelik) {
      await pool.query(`INSERT INTO unit_memberships (employee_id, unit_id, baslangic) VALUES ($1, $2, '2026-01-01')`, [id[k], u]);
    }
    await pool.query(`INSERT INTO offices (ad, kod, ogle_baslangic, ogle_bitis) VALUES ('İstanbul', 'IST', '12:30', '13:30')`);
    sablon = Object.fromEntries((await pool.query(`SELECT ad, id FROM permission_templates`)).rows.map((r) => [r.ad, r.id]));
    auth = await createTestAuth();
    app = await buildApp(createDb(pool), { logger: false }, { userAuth: auth.userAuth });
  });

  afterAll(async () => {
    await app?.close();
    await pool?.end();
  });

  it("genel müdür her yetkiye şirket genelinde sahip; birim yöneticisi kendi biriminde görür ve görev atar", async () => {
    const gm = (await call("gm", "GET", "/manage/me")).json();
    expect(gm.genel_mudur).toBe(true);
    expect(gm.yetkiler).toHaveLength(13);
    expect(gm.yetkiler.every((y: { sirket: boolean }) => y.sirket)).toBe(true);

    const lider = (await call("lider", "GET", "/manage/me")).json();
    expect(lider.genel_mudur).toBe(false);
    expect(lider.yetkiler.map((y: { yetki: string }) => y.yetki)).toEqual(["PERSONEL_GORUNTULE", "GOREV_ATA"]);
    expect(lider.yetkiler[0]).toMatchObject({ sirket: false, birimler: [birim.a], kaynaklar: ["YONETICI"] });

    expect((await call("yardimci", "GET", "/manage/employees")).statusCode).toBe(403);
    const liste = (await call("lider", "GET", "/manage/employees")).json();
    expect(liste.personel.map((p: { ad_soyad: string }) => p.ad_soyad).sort()).toEqual(["ali", "lider"]);
  });

  it("müdür yardımcısı şablonu birim kapsamıyla: kapsamdakini yönetir, dışındakine ve yetki vermeye dokunamaz", async () => {
    const r = await call("gm", "POST", "/manage/permissions/assignments", { employee_id: id.yardimci, sablon_id: sablon["Müdür yardımcısı"], birim_id: birim.yazilim });
    expect(r.statusCode).toBe(201);

    const liste = (await call("yardimci", "GET", "/manage/employees")).json();
    expect(liste.personel.map((p: { ad_soyad: string }) => p.ad_soyad).sort()).toEqual(["ali", "gm", "lider", "yardimci"]);

    // Mesai: kapsamdaki kişi evet, Satış hayır, kendisi hayır, genel müdür hayır.
    expect((await call("yardimci", "PATCH", `/manage/employees/${id.ali}`, { mesai_baslangic: "08:30", mesai_bitis: "17:30" })).json())
      .toMatchObject({ mesai_baslangic: "08:30", mesai_bitis: "17:30" });
    expect((await call("yardimci", "PATCH", `/manage/employees/${id.satisci}`, { mesai_baslangic: "08:30", mesai_bitis: "17:30" })).statusCode).toBe(403);
    expect((await call("yardimci", "PATCH", `/manage/employees/${id.yardimci}`, { gunluk_mola_dk: 120 })).statusCode).toBe(403);
    expect((await call("yardimci", "PATCH", `/manage/employees/${id.gm}`, { ad_soyad: "x" })).statusCode).toBe(403);
    expect((await call("yardimci", "PATCH", `/manage/employees/${id.ali}`, { mesai_baslangic: "08:30" })).statusCode).toBe(200);
    expect((await call("yardimci", "PATCH", `/manage/employees/${id.ali}`, { mesai_baslangic: null })).statusCode).toBe(400);

    // İşten çıkarma ve yetki verme şablonda yok.
    expect((await call("yardimci", "POST", `/manage/employees/${id.ali}/terminate`, { ayrilis: "2026-06-01" })).statusCode).toBe(403);
    expect((await call("yardimci", "GET", "/manage/permissions")).statusCode).toBe(403);

    const denetim = await pool.query(`SELECT islem FROM audit_log WHERE hedef = $1 ORDER BY id`, [`employee:${id.ali}`]);
    expect(denetim.rows.map((x) => x.islem)).toContain("PERSONEL_DUZENLE");
  });

  it("işe alma: kapsamdaki birime personel numarasıyla; e-posta tekil; şirkete doğrudan bağlanamaz", async () => {
    const r = await call("yardimci", "POST", "/manage/employees", {
      ad_soyad: "Yeni Kişi", eposta: "Yeni@Firma.test", birim_id: birim.a, ofis_kodu: "IST", ise_giris: "2026-11-01",
    });
    expect(r.statusCode).toBe(201);
    expect(r.json()).toMatchObject({
      crm_personel_id: "P-0001", eposta: "yeni@firma.test", birim: { id: birim.a, ad: "Ekip A" }, ofis_kodu: "IST",
      mesai_baslangic: "09:00", mesai_bitis: "18:00", calisma_gunleri: [1, 2, 3, 4, 5], aktif: true,
    });
    // Yeni kişi hemen giriş yapabilir.
    expect((await call("P-0001", "GET", "/manage/me")).statusCode).toBe(200);

    expect((await call("yardimci", "POST", "/manage/employees", { ad_soyad: "X", eposta: "yeni@firma.test", birim_id: birim.a })).statusCode).toBe(409);
    expect((await call("yardimci", "POST", "/manage/employees", { ad_soyad: "X", eposta: "x@firma.test", birim_id: birim.satis })).statusCode).toBe(403);
    expect((await call("gm", "POST", "/manage/employees", { ad_soyad: "X", eposta: "x@firma.test", birim_id: birim.sirket })).statusCode).toBe(400);
  });

  it("toplu işe alma: önce satır satır doğrular; hata varsa kimse eklenmez; hatasızsa hepsi birden", async () => {
    const say = async () => Number((await pool.query(`SELECT count(*) FROM employees`)).rows[0].count);
    const once = await say();
    const kisi = (ad: string, eposta: string, ek: object = {}) => ({ ad_soyad: ad, eposta, birim_id: birim.a, ...ek });
    const hatali = [
      kisi("Bir", "bir@firma.test", { ofis_kodu: "IST" }),
      kisi("Bir Tekrar", "BIR@firma.test"),
      kisi("Kayıtlı", "ali@firma.test"),
      kisi("Ofissiz", "ofis@firma.test", { ofis_kodu: "YOK" }),
      kisi("Şirkete", "sirket@firma.test", { birim_id: birim.sirket }),
    ];
    const d = await call("gm", "POST", "/manage/employees/import", { kisiler: hatali, uygula: true });
    expect(d.statusCode).toBe(200);
    expect(d.json().uygulandi).toBe(false);
    expect(d.json().satirlar.map((r: { durum: string }) => r.durum)).toEqual(["HAZIR", "HATA", "HATA", "HATA", "HATA"]);
    expect(d.json().satirlar[1].hata).toContain("1. satır");
    expect(await say()).toBe(once);
    // Yetki kapsamı satır bazında: yardımcı Satış'a ekleyemez.
    const k = await call("yardimci", "POST", "/manage/employees/import", { kisiler: [kisi("S", "s@firma.test", { birim_id: birim.satis })] });
    expect(k.json().satirlar[0]).toMatchObject({ durum: "HATA", hata: "Bu birime personel ekleme yetkin yok" });

    const iyi = [kisi("Bir", "bir@firma.test", { ofis_kodu: "IST" }), kisi("İki", "iki@firma.test", { mesai_baslangic: "08:00", mesai_bitis: "17:00" })];
    const on = (await call("gm", "POST", "/manage/employees/import", { kisiler: iyi })).json();
    expect(on).toMatchObject({ uygulandi: false, satirlar: [{ durum: "HAZIR" }, { durum: "HAZIR" }] });
    expect(await say()).toBe(once);
    const ek = (await call("gm", "POST", "/manage/employees/import", { kisiler: iyi, uygula: true })).json();
    expect(ek.uygulandi).toBe(true);
    expect(ek.satirlar.map((r: { durum: string; personel_no: string }) => [r.durum, r.personel_no])).toEqual([
      ["EKLENDI", expect.stringMatching(/^P-\d{4}$/)],
      ["EKLENDI", expect.stringMatching(/^P-\d{4}$/)],
    ]);
    expect(await say()).toBe(once + 2);
    const iki = (await pool.query(`SELECT mesai_baslangic::text FROM employees WHERE eposta = 'iki@firma.test'`)).rows[0];
    expect(iki.mesai_baslangic).toBe("08:00:00");
    const { rows } = await pool.query(`SELECT count(*)::int AS n FROM audit_log WHERE islem = 'PERSONEL_TOPLU_EKLE'`);
    expect(rows[0].n).toBe(1);
  });

  it("denetim kaydı: genel müdür ve İK görür; kişi ve işlem süzülür; sayfalanır", async () => {
    expect((await call("ali", "GET", "/manage/audit")).statusCode).toBe(403);
    expect((await call("yardimci", "GET", "/manage/audit")).statusCode).toBe(403);
    const ik = await app.inject({
      method: "GET",
      url: "/api/v1/manage/audit?islem=PERSONEL_EKLE",
      headers: { authorization: `Bearer ${await auth.userToken("P-SATISCI", { roller: ["IK"] })}` },
    });
    expect(ik.statusCode).toBe(200);
    const kayit = ik.json().kayitlar as { islem: string; yapan: { id: string }; hedef_kisi: { ad: string } | null }[];
    expect(kayit.length).toBeGreaterThanOrEqual(3);
    expect(kayit.every((k) => k.islem === "PERSONEL_EKLE" && k.hedef_kisi !== null)).toBe(true);
    expect(ik.json().islemler).toEqual(expect.arrayContaining(["PERSONEL_EKLE", "PERSONEL_TOPLU_EKLE"]));

    const s1 = (await call("gm", "GET", "/manage/audit?limit=2")).json();
    expect(s1.kayitlar).toHaveLength(2);
    expect(s1.sonraki).toBe(s1.kayitlar[1].id);
    const s2 = (await call("gm", "GET", `/manage/audit?limit=2&once=${s1.sonraki}`)).json();
    expect(s2.kayitlar[0].id).toBeLessThan(s1.sonraki);

    const yeni = (await pool.query(`SELECT id FROM employees WHERE eposta = 'yeni@firma.test'`)).rows[0].id;
    const kisi = (await call("gm", "GET", `/manage/audit?kisi=${yeni}`)).json().kayitlar;
    expect(kisi.map((k: { hedef: string }) => k.hedef)).toContain(`employee:${yeni}`);
  });

  it("yetki verme: yalnızca sahip olunan yetki, kendi kapsamında, kendine değil; geri alma aynı kurala bağlı", async () => {
    const yv = await call("gm", "POST", "/manage/permissions/assignments", { employee_id: id.yardimci, yetki: "YETKI_VER", birim_id: birim.yazilim });
    expect(yv.statusCode).toBe(201);

    const ok = await call("yardimci", "POST", "/manage/permissions/assignments", { employee_id: id.ali, yetki: "GOREV_ATA", birim_id: birim.a });
    expect(ok.statusCode).toBe(201);
    // Sahip olmadığı yetki, kapsam dışı birim, şirket geneli, kendisi, kapsam dışı kişi.
    expect((await call("yardimci", "POST", "/manage/permissions/assignments", { employee_id: id.ali, yetki: "PERSONEL_CIKAR", birim_id: birim.a })).statusCode).toBe(403);
    expect((await call("yardimci", "POST", "/manage/permissions/assignments", { employee_id: id.ali, yetki: "GOREV_ATA", birim_id: birim.satis })).statusCode).toBe(403);
    expect((await call("yardimci", "POST", "/manage/permissions/assignments", { employee_id: id.ali, yetki: "GOREV_ATA", birim_id: null })).statusCode).toBe(403);
    expect((await call("yardimci", "POST", "/manage/permissions/assignments", { employee_id: id.yardimci, yetki: "GOREV_ATA", birim_id: birim.a })).statusCode).toBe(403);
    expect((await call("yardimci", "POST", "/manage/permissions/assignments", { employee_id: id.satisci, yetki: "GOREV_ATA", birim_id: birim.a })).statusCode).toBe(403);
    // Şirket geneli yetki birim kapsamıyla verilemez.
    expect((await call("gm", "POST", "/manage/permissions/assignments", { employee_id: id.ali, sablon_id: sablon["İnsan kaynakları"], birim_id: birim.a })).statusCode).toBe(400);

    const liste = (await call("yardimci", "GET", "/manage/permissions")).json();
    expect(liste.atamalar.map((a: { employee_id: string }) => a.employee_id).sort()).toEqual([id.ali, id.yardimci, id.yardimci].sort());

    // Genel müdürün verdiği YETKI_VER'i yardımcı geri alamaz (kendi kaydı).
    expect((await call("yardimci", "DELETE", `/manage/permissions/assignments/${yv.json().id}`)).statusCode).toBe(403);
    // Ali'nin görev atama yetkisi: Yazılım'daki (Ekip A) kişiye görev atar, Satış'takine atamaz.
    expect((await call("ali", "POST", "/tasks", { id: randomUUID(), baslik: "Kod incelemesi", atanan_id: id.lider })).statusCode).toBe(201);
    expect((await call("ali", "POST", "/tasks", { id: randomUUID(), baslik: "Teklif", atanan_id: id.satisci })).statusCode).toBe(403);
    expect((await call("yardimci", "DELETE", `/manage/permissions/assignments/${ok.json().id}`)).statusCode).toBe(200);
    expect((await call("ali", "POST", "/tasks", { id: randomUUID(), baslik: "Kod incelemesi 2", atanan_id: id.lider })).statusCode).toBe(403);
  });

  it("kaldırılan yetki şablondan gelse bile etkisiz; kaldırma geri alınabilir", async () => {
    expect((await call("gm", "PUT", "/manage/permissions/revokes", { employee_id: id.yardimci, yetki: "MESAI_DUZENLE", kaldirildi: true })).statusCode).toBe(200);
    expect((await call("yardimci", "PATCH", `/manage/employees/${id.ali}`, { mesai_bitis: "18:30" })).statusCode).toBe(403);
    const etkin = (await call("gm", "GET", `/manage/employees/${id.yardimci}/permissions`)).json();
    expect(etkin.yetkiler.map((y: { yetki: string }) => y.yetki)).not.toContain("MESAI_DUZENLE");
    expect((await call("gm", "PUT", "/manage/permissions/revokes", { employee_id: id.yardimci, yetki: "MESAI_DUZENLE", kaldirildi: false })).statusCode).toBe(200);
    expect((await call("yardimci", "PATCH", `/manage/employees/${id.ali}`, { mesai_bitis: "18:30" })).statusCode).toBe(200);
  });

  it("birimler: kapsamda alt birim açılır, yönetici üst birimi kapsayan yetkiyle değişir, döngü reddedilir", async () => {
    const yeni = await call("yardimci", "POST", "/manage/units", { ad: "Ekip B", tur: "EKIP", ust_birim_id: birim.yazilim, yonetici_id: id.ali });
    expect(yeni.statusCode).toBe(201);
    expect(yeni.json()).toMatchObject({ crm_birim_id: "B-0001", ust_birim_id: birim.yazilim, yonetici: { id: id.ali } });
    expect((await call("yardimci", "POST", "/manage/units", { ad: "Pazarlama", tur: "DEPARTMAN", ust_birim_id: birim.sirket })).statusCode).toBe(403);
    // Yazılım'ın üst birimi şirket: yöneticisini yalnızca şirket kapsamı değiştirir.
    expect((await call("yardimci", "PATCH", `/manage/units/${birim.yazilim}`, { yonetici_id: id.yardimci })).statusCode).toBe(403);
    expect((await call("gm", "PATCH", `/manage/units/${birim.yazilim}`, { yonetici_id: id.yardimci })).statusCode).toBe(200);
    expect((await call("gm", "PATCH", `/manage/units/${birim.yazilim}`, { ust_birim_id: birim.a })).statusCode).toBe(400);
    expect((await call("yardimci", "PATCH", `/manage/units/${birim.sirket}`, { yonetici_id: id.yardimci })).statusCode).toBe(403);
  });

  it("günlük mola hakkı: kişide yoksa ekibinden yukarı ilk tanımlı birim", async () => {
    expect(await breakAllowance(createDb(pool), id.ali, "2026-12-01")).toBeNull();
    expect((await call("yardimci", "PATCH", `/manage/units/${birim.yazilim}`, { gunluk_mola_dk: 60 })).statusCode).toBe(200);
    expect(await breakAllowance(createDb(pool), id.ali, "2026-12-01")).toBe(60);
    expect((await call("yardimci", "PATCH", `/manage/employees/${id.ali}`, { gunluk_mola_dk: 45 })).statusCode).toBe(200);
    expect(await breakAllowance(createDb(pool), id.ali, "2026-12-01")).toBe(45);
    const ali = (await call("gm", "GET", "/manage/employees")).json().personel.find((p: { id: string }) => p.id === id.ali);
    expect(ali).toMatchObject({ gunluk_mola_dk: 45, etkin_mola_dk: 45 });
    // Öğle arası yalnızca şirket genelinde.
    expect((await call("yardimci", "PATCH", "/manage/offices/IST", { ogle_baslangic: "12:00", ogle_bitis: "13:00" })).statusCode).toBe(403);
    expect((await call("gm", "PATCH", "/manage/offices/IST", { ogle_baslangic: "12:00", ogle_bitis: "13:00" })).statusCode).toBe(200);
    expect((await call("gm", "GET", "/manage/offices")).json().ofisler[0]).toMatchObject({ ogle_baslangic: "12:00", ogle_bitis: "13:00" });
  });

  it("işten çıkarma: yönetici olduğu birim varsa önce devir; çıkarılan kişi giriş yapamaz, üyeliği kapanır", async () => {
    expect((await call("gm", "POST", `/manage/employees/${id.ali}/terminate`, { ayrilis: "2026-11-30" })).statusCode).toBe(409);
    const b = (await call("gm", "GET", "/manage/units")).json().birimler.find((u: { ad: string }) => u.ad === "Ekip B");
    expect((await call("gm", "PATCH", `/manage/units/${b.id}`, { yonetici_id: null })).statusCode).toBe(200);
    expect((await call("gm", "POST", `/manage/employees/${id.ali}/terminate`, { ayrilis: "2999-01-01" })).statusCode).toBe(400);
    const r = await call("gm", "POST", `/manage/employees/${id.ali}/terminate`, { ayrilis: "2026-11-30" });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ aktif: false, ayrilis: "2026-11-30", birim: null });
    expect((await call("ali", "GET", "/manage/me")).statusCode).toBe(403);
    const m = await pool.query(`SELECT bitis::text FROM unit_memberships WHERE employee_id = $1`, [id.ali]);
    expect(m.rows).toEqual([{ bitis: "2026-12-01" }]);
    expect((await call("gm", "GET", "/manage/employees?durum=ayrilan")).json().personel.map((p: { id: string }) => p.id)).toEqual([id.ali]);
    expect((await call("gm", "POST", `/manage/employees/${id.gm}/terminate`, { ayrilis: "2026-11-30" })).statusCode).toBe(403);
  });

  it("şablonlar: şirket geneli YETKI_VER ile; şablon değişikliği taşıyanları etkiler", async () => {
    expect((await call("yardimci", "POST", "/manage/permission-templates", { ad: "Deneme", yetkiler: ["GOREV_ATA"] })).statusCode).toBe(403);
    const s = await call("gm", "POST", "/manage/permission-templates", { ad: "Proje yöneticisi", yetkiler: ["PERSONEL_GORUNTULE"] });
    expect(s.statusCode).toBe(201);
    await call("gm", "POST", "/manage/permissions/assignments", { employee_id: id.satisci, sablon_id: s.json().id, birim_id: birim.satis });
    expect((await call("satisci", "POST", "/tasks", { id: randomUUID(), baslik: "x", atanan_id: id.lider })).statusCode).toBe(403);
    await call("gm", "PATCH", `/manage/permission-templates/${s.json().id}`, { yetkiler: ["PERSONEL_GORUNTULE", "GOREV_ATA"] });
    const satis = (await call("satisci", "GET", "/manage/me")).json();
    expect(satis.yetkiler.find((y: { yetki: string }) => y.yetki === "GOREV_ATA")).toMatchObject({ birimler: [birim.satis], kaynaklar: ["SABLON"] });
    expect((await call("gm", "DELETE", `/manage/permission-templates/${s.json().id}`)).statusCode).toBe(200);
    expect((await call("satisci", "GET", "/manage/me")).json().yetkiler).toEqual([]);
  });

  it("şirket geneli yetkinin (İK) kaldırılması birime bağlı denetlenmez", async () => {
    // Önceden kişinin birimiyle denetlenip "IK yalnızca şirket genelinde verilir" (400) dönüyordu.
    expect((await call("gm", "PUT", "/manage/permissions/revokes", { employee_id: id.lider, yetki: "IK", kaldirildi: true })).statusCode).toBe(200);
    expect((await pool.query(`SELECT yetki FROM permission_revokes WHERE employee_id = $1`, [id.lider])).rows).toEqual([{ yetki: "IK" }]);
    // Yardımcının YETKI_VER'i Yazılım kapsamında; İK'yı şirket genelinde tutmadığı için geri alamaz.
    const r = await call("yardimci", "PUT", "/manage/permissions/revokes", { employee_id: id.lider, yetki: "IK", kaldirildi: false });
    expect(r.statusCode).toBe(403);
    expect((await call("gm", "PUT", "/manage/permissions/revokes", { employee_id: id.lider, yetki: "IK", kaldirildi: false })).statusCode).toBe(200);
  });

  it("kendini birim yöneticisi yapma yalnızca genel müdüre açık", async () => {
    const r = await call("yardimci", "POST", "/manage/units", { ad: "Ekip C", tur: "EKIP", ust_birim_id: birim.yazilim, yonetici_id: id.yardimci });
    expect(r.statusCode).toBe(403);
    expect(r.json().hata).toBe("Kendini birim yöneticisi yapamazsın; bunu genel müdür yapar");
    expect((await call("yardimci", "PATCH", `/manage/units/${birim.a}`, { yonetici_id: id.yardimci })).statusCode).toBe(403);
    // Başkasını atayabilir; genel müdür kendini de atayabilir.
    expect((await call("yardimci", "PATCH", `/manage/units/${birim.a}`, { yonetici_id: id.satisci })).statusCode).toBe(200);
    expect((await call("yardimci", "PATCH", `/manage/units/${birim.a}`, { yonetici_id: id.lider })).statusCode).toBe(200);
    expect((await call("gm", "PATCH", `/manage/units/${birim.satis}`, { yonetici_id: id.gm })).statusCode).toBe(200);
    expect((await call("gm", "PATCH", `/manage/units/${birim.satis}`, { yonetici_id: null })).statusCode).toBe(200);
  });

  it("imha edilmiş kişinin yetki ataması geri alınırken 404", async () => {
    const kisi = randomUUID();
    await pool.query(`INSERT INTO employees (id, crm_personel_id, aktif) VALUES ($1, 'P-IMHA', true)`, [kisi]);
    await pool.query(`INSERT INTO unit_memberships (employee_id, unit_id, baslangic) VALUES ($1, $2, '2026-01-01')`, [kisi, birim.satis]);
    const a = await call("gm", "POST", "/manage/permissions/assignments", { employee_id: kisi, yetki: "GOREV_ATA", birim_id: birim.satis });
    expect(a.statusCode).toBe(201);
    await pool.query(`UPDATE employees SET aktif = false, imha_zamani = now() WHERE id = $1`, [kisi]);
    const r = await call("gm", "DELETE", `/manage/permissions/assignments/${a.json().id}`);
    expect(r.statusCode).toBe(404);
    expect(r.json().hata).toBe("Çalışan bulunamadı");
  });

  it("eşzamanlı işe almada aynı e-posta: tekil indeks ihlali 409 döner", async () => {
    const c = await pool.connect();
    try {
      // Başka bir işlem aynı e-postayı yazmış ama henüz bitirmemiş: ön denetim onu görmez, ekleme indekste bekler.
      await c.query("BEGIN");
      await c.query(`INSERT INTO employees (id, crm_personel_id, eposta) VALUES ($1, 'P-YARIS', 'yaris@firma.test')`, [randomUUID()]);
      const istek = call("gm", "POST", "/manage/employees", { ad_soyad: "Yarış", eposta: "Yaris@firma.test", birim_id: birim.a });
      for (let i = 0; ; i++) {
        const { rows } = await pool.query(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND wait_event = 'transactionid'`);
        if (rows[0].n > 0) break;
        if (i > 200) throw new Error("istek beklemedi");
        await new Promise((r) => setTimeout(r, 25));
      }
      await c.query("COMMIT");
      const r = await istek;
      expect(r.statusCode).toBe(409);
      expect(r.json().hata).toBe("Bu e-posta adresiyle kayıtlı bir personel var");
    } finally {
      c.release();
    }
  });

  it("ileri tarihli işten çıkış: kişi aktif kalır, gün bitince günlük iş pasifleştirir; plan geri alınabilir", async () => {
    const tz = "Europe/Istanbul";
    const bugun = businessDayOf(new Date(), tz);
    const ileri = addDays(bugun, 10);
    const r = await call("gm", "POST", `/manage/employees/${id.satisci}/terminate`, { ayrilis: ileri, gerekce: "İstifa" });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ aktif: true, ayrilis: ileri, birim: { id: birim.satis } });
    expect((await call("satisci", "GET", "/manage/me")).statusCode).toBe(200);
    // Plan değiştirilebilir; bir yıldan ileri olamaz.
    expect((await call("gm", "POST", `/manage/employees/${id.satisci}/terminate`, { ayrilis: addDays(bugun, 400) })).statusCode).toBe(400);
    const sonra = addDays(bugun, 12);
    expect((await call("gm", "POST", `/manage/employees/${id.satisci}/terminate`, { ayrilis: sonra, gerekce: null })).json()).toMatchObject({
      aktif: true,
      ayrilis: sonra,
    });
    // Ayrılışı planlanmış kişi yönetici yapılamaz.
    const y = await call("gm", "PATCH", `/manage/units/${birim.satis}`, { yonetici_id: id.satisci });
    expect(y.statusCode).toBe(400);
    expect(y.json().hata).toBe("Ayrılışı planlanmış kişi yönetici yapılamaz");

    // Geri alma: yetkisi olmayan 403; plan yoksa ya da kişi ayrılmışsa 409.
    expect((await call("yardimci", "DELETE", `/manage/employees/${id.satisci}/terminate`)).statusCode).toBe(403);
    const iptal = await call("gm", "DELETE", `/manage/employees/${id.satisci}/terminate`);
    expect(iptal.statusCode).toBe(200);
    expect(iptal.json()).toMatchObject({ id: id.satisci, aktif: true, ayrilis: null, birim: { id: birim.satis } });
    const yok = await call("gm", "DELETE", `/manage/employees/${id.satisci}/terminate`);
    expect(yok.statusCode).toBe(409);
    expect(yok.json().hata).toBe("Planlanmış bir ayrılış yok");
    expect((await call("gm", "DELETE", `/manage/employees/${id.ali}/terminate`)).statusCode).toBe(409);
    const islemler = async () =>
      (
        await pool.query(`SELECT islem FROM audit_log WHERE hedef = $1 AND islem LIKE 'PERSONEL_C%' ORDER BY id`, [`employee:${id.satisci}`])
      ).rows.map((x) => x.islem);
    expect(await islemler()).toEqual(["PERSONEL_CIKIS_PLANI", "PERSONEL_CIKIS_PLANI", "PERSONEL_CIKIS_IPTAL"]);

    // Günlük iş: ayrılış günü (05:00 sınırıyla) bitmeden dokunmaz, bitince pasifleştirir; yapan planlayandır.
    expect((await call("gm", "POST", `/manage/employees/${id.satisci}/terminate`, { ayrilis: ileri, gerekce: "İstifa" })).statusCode).toBe(200);
    const db = createDb(pool);
    // CRM eşitlemesi çıkışı planlanmış kişiyi birim yöneticisi yapmış olabilir: ayrılınca birim yöneticisiz kalır.
    const birimYoneticisi = async () => (await pool.query(`SELECT yonetici_id FROM org_units WHERE id = $1`, [birim.satis])).rows[0].yonetici_id;
    const eskiYonetici = await birimYoneticisi();
    await pool.query(`UPDATE org_units SET yonetici_id = $1 WHERE id = $2`, [id.satisci, birim.satis]);
    expect(await applyPlannedExits(db, zonedToUtc(addDays(ileri, 1), "04:59", tz))).toBe(0);
    expect(await birimYoneticisi()).toBe(id.satisci);
    expect(await applyPlannedExits(db, zonedToUtc(addDays(ileri, 1), "05:01", tz))).toBe(1);
    expect(await birimYoneticisi()).toBeNull();
    await pool.query(`UPDATE org_units SET yonetici_id = $1 WHERE id = $2`, [eskiYonetici, birim.satis]);
    expect(await applyPlannedExits(db, zonedToUtc(addDays(ileri, 1), "06:00", tz))).toBe(0);
    const ayrilan = (await call("gm", "GET", "/manage/employees?durum=ayrilan")).json().personel.find((p: { id: string }) => p.id === id.satisci);
    expect(ayrilan).toMatchObject({ aktif: false, ayrilis: ileri, birim: null });
    expect((await pool.query(`SELECT bitis::text FROM unit_memberships WHERE employee_id = $1`, [id.satisci])).rows).toEqual([{ bitis: addDays(ileri, 1) }]);
    const cikis = await pool.query(`SELECT yapan, ayrinti FROM audit_log WHERE hedef = $1 AND islem = 'PERSONEL_CIKAR'`, [`employee:${id.satisci}`]);
    expect(cikis.rows).toEqual([{ yapan: id.gm, ayrinti: { ayrilis: ileri, gerekce: "İstifa", planli: true } }]);
    expect((await call("satisci", "GET", "/manage/me")).statusCode).toBe(403);
  });
});
