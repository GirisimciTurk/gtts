/**
 * Şifre sıfırlama yetkisi (POST /manage/employees/{id}/password-reset): kapsam, kendisi, genel müdür,
 * ayrılan, yöneticisi ve kendinden geniş yetki (şablon, yöneticilik, CRM token rolleri, ik_rolu_goruldu);
 * denetim kaydında şifre yok; kişiye bildirim gider.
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

describe.skipIf(!url)("Şifre sıfırlama yetkisi", () => {
  let pool: pg.Pool;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let auth: TestAuth;
  const kisiler = ["gm", "yardimci", "lider", "ali", "veli", "satisci", "ik", "sysadm", "ayrilan"] as const;
  type Kisi = (typeof kisiler)[number];
  const id = Object.fromEntries(kisiler.map((k) => [k, randomUUID()])) as Record<Kisi, string>;
  const no = (k: Kisi) => `P-${k.toUpperCase()}`;
  const birim = { sirket: randomUUID(), yazilim: randomUUID(), a: randomUUID(), satis: randomUUID() };

  const sifirla = async (kim: Kisi, hedef: Kisi, govde: Record<string, unknown> = {}, roller: string[] = []) =>
    app.inject({
      method: "POST",
      url: `/api/v1/manage/employees/${id[hedef]}/password-reset`,
      headers: { authorization: `Bearer ${await auth.userToken(no(kim), { roller })}` },
      payload: { crm_personel_id: no(hedef), ...govde },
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
        `INSERT INTO employees (id, crm_personel_id, ad_soyad, eposta, mesai_baslangic, mesai_bitis, aktif) VALUES ($1, $2, $3, $4, '09:00', '18:00', $5)`,
        [id[k], no(k), k, `${k}@firma.test`, k !== "ayrilan"],
      );
    }
    await pool.query(
      `INSERT INTO org_units (id, crm_birim_id, ad, tur, ust_birim_id, yonetici_id) VALUES
         ($1, 'S', 'Şirket', 'SIRKET', NULL, $5), ($2, 'Y', 'Yazılım', 'DEPARTMAN', $1, NULL),
         ($3, 'A', 'Ekip A', 'EKIP', $2, $6), ($4, 'SAT', 'Satış', 'DEPARTMAN', $1, NULL)`,
      [birim.sirket, birim.yazilim, birim.a, birim.satis, id.gm, id.lider],
    );
    const uyelik: [Kisi, string][] = [
      ["gm", birim.yazilim], ["yardimci", birim.yazilim], ["ik", birim.yazilim], ["lider", birim.a], ["ali", birim.a],
      ["veli", birim.a], ["sysadm", birim.a], ["ayrilan", birim.a], ["satisci", birim.satis],
    ];
    for (const [k, u] of uyelik) {
      await pool.query(`INSERT INTO unit_memberships (employee_id, unit_id, baslangic) VALUES ($1, $2, '2026-01-01')`, [id[k], u]);
    }
    const sablon = Object.fromEntries((await pool.query(`SELECT ad, id FROM permission_templates`)).rows.map((r) => [r.ad, r.id]));
    await pool.query(`INSERT INTO permission_assignments (employee_id, template_id, birim_id) VALUES ($1, $2, $3), ($4, $5, NULL)`, [
      id.yardimci, sablon["Müdür yardımcısı"], birim.yazilim, id.ik, sablon["İnsan kaynakları"],
    ]);
    // Veli, kendi ekibinde personel kartı düzenleyebilir (yöneticisi lider).
    await pool.query(`INSERT INTO permission_assignments (employee_id, yetki, birim_id) VALUES ($1, 'PERSONEL_DUZENLE', $2)`, [id.veli, birim.a]);
    auth = await createTestAuth();
    app = await buildApp(createDb(pool), { logger: false }, { userAuth: auth.userAuth });
  });

  afterAll(async () => {
    await app?.close();
    await pool?.end();
  });

  it("kapsamdaki kişi: 200, denetim kaydında şifre yok, kişiye bildirim gider", async () => {
    const r = await sifirla("yardimci", "ali", { sifre: "asla-gonderilmez" });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ employee_id: id.ali, crm_personel_id: no("ali"), ad_soyad: "ali" });
    const kayit = (await pool.query(`SELECT yapan, ayrinti FROM audit_log WHERE islem = 'SIFRE_SIFIRLAMA' AND hedef = $1`, [`employee:${id.ali}`])).rows;
    expect(kayit).toHaveLength(1);
    expect(kayit[0].yapan).toBe(id.yardimci);
    expect(JSON.stringify(kayit[0].ayrinti)).not.toContain("asla-gonderilmez");
    const bildirim = (await pool.query(`SELECT baslik, govde, baglanti FROM notifications WHERE alici_id = $1`, [id.ali])).rows;
    expect(bildirim).toHaveLength(1);
    expect(bildirim[0]).toMatchObject({ baslik: "Şifren sıfırlandı", baglanti: { ekran: "hesap" } });
    expect(bildirim[0].govde).toContain("yardimci");

    // Ekip liderinin yöneticilikten gelen yetkileri (Ekip A'da görüntüleme ve görev atama) yardımcının kapsamında.
    expect((await sifirla("yardimci", "lider")).statusCode).toBe(200);
    // Genel müdür herkesin (kendisi hariç) şifresini sıfırlayabilir.
    expect((await sifirla("gm", "ik")).statusCode).toBe(200);
  });

  it("kapsam dışı, kendisi, genel müdür, ayrılan ve yanlış personel numarası reddedilir", async () => {
    expect((await sifirla("yardimci", "satisci")).statusCode).toBe(403);
    expect((await sifirla("ali", "veli")).statusCode).toBe(403);
    const kendisi = await sifirla("yardimci", "yardimci");
    expect(kendisi.statusCode).toBe(403);
    expect(kendisi.json().hata).toBe("Kendi şifreni Hesabım'dan değiştirirsin");
    expect((await sifirla("gm", "gm")).statusCode).toBe(403);
    const gm = await sifirla("ik", "gm");
    expect(gm.statusCode).toBe(403);
    expect(gm.json().hata).toBe("Genel müdürün şifresi sıfırlanamaz");
    expect((await sifirla("yardimci", "ayrilan")).statusCode).toBe(409);
    const yanlis = await sifirla("yardimci", "ali", { crm_personel_id: no("veli") });
    expect(yanlis.statusCode).toBe(409);
    expect((await sifirla("yardimci", "ali", { crm_personel_id: undefined })).statusCode).toBe(400);
    expect((await app.inject({ method: "POST", url: `/api/v1/manage/employees/${randomUUID()}/password-reset`, headers: {
      authorization: `Bearer ${await auth.userToken(no("gm"))}` }, payload: { crm_personel_id: "P-YOK" } })).statusCode).toBe(404);
  });

  it("yöneticisinin şifresini sıfırlayamaz (kapsamda olsa bile)", async () => {
    const r = await sifirla("veli", "lider");
    expect(r.statusCode).toBe(403);
    expect(r.json().hata).toBe("Yöneticinin şifresini sıfırlayamazsın");
    // Aynı yetkiyle ekip arkadaşına verebilir.
    expect((await sifirla("veli", "ali")).statusCode).toBe(200);
  });

  it("kendinden geniş yetkisi olanın şifresi sıfırlanamaz: şablon, CRM token rolü, İK rolüyle görülme", async () => {
    // İK şablonu (şirket geneli İK, işten çıkarma…) müdür yardımcısında yok.
    const ik = await sifirla("yardimci", "ik");
    expect(ik.statusCode).toBe(403);
    expect(ik.json().hata).toContain("IK");
    // Sistem yöneticisi rolü yalnızca CRM token'ında: CRM bildirince reddedilir, bildirmezse kişi sıradan çalışandır.
    const sys = await sifirla("yardimci", "sysadm", { hedef_roller: ["SISTEM_YONETICISI", "BILINMEYEN"] });
    expect(sys.statusCode).toBe(403);
    expect(sys.json().hata).toContain("SISTEM_YONETIMI");
    expect((await sifirla("yardimci", "sysadm", { hedef_roller: [] })).statusCode).toBe(200);
    // Son bir saatte İK rolüyle görülen kişi CRM bildirmese de İK sayılır.
    await pool.query(`UPDATE employees SET ik_rolu_goruldu = now() WHERE id = $1`, [id.sysadm]);
    const goruldu = await sifirla("yardimci", "sysadm");
    expect(goruldu.statusCode).toBe(403);
    expect(goruldu.json().hata).toContain("IK");
    // İK token rolüyle gelen İK çalışanı (şirket geneli IK + şablon) aynı kişinin şifresini verebilir.
    expect((await sifirla("ik", "sysadm", {}, ["IK"])).statusCode).toBe(200);
  });
});
