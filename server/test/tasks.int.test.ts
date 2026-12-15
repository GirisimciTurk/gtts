/**
 * Görev listesi ve proje listesi (/tasks, /projects): kendine açma, yönetici zinciri ataması, ekip
 * arkadaşına ve başka departmana atama yasağı, görünürlük (RLS), tamamlama, yeniden atama, sayfalama,
 * proje listesini ekibin yönetici zincirinin yönetmesi, iptal edilen vekaletin yetki vermemesi, görevi açanın
 * ve GOREV_ATA yetkisi olanın düzenlemesi, çalışanın iptal ettiği görevin listelenmemesi.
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

describe.skipIf(!url)("Görevler ve proje listesi", () => {
  let pool: pg.Pool;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let auth: TestAuth;
  const kisiler = ["ali", "ayse", "lider", "can", "mudur", "zeynep", "ik", "vekil"] as const;
  type Kisi = (typeof kisiler)[number];
  const id = Object.fromEntries(kisiler.map((k) => [k, randomUUID()])) as Record<Kisi, string>;
  const birim = { dept: randomUUID(), a: randomUUID(), b: randomUUID(), dept2: randomUUID() };
  const projeA = randomUUID();
  const projeB = randomUUID();

  const call = async (kim: Kisi, method: "GET" | "POST" | "PATCH", path: string, payload?: Record<string, unknown>, roller?: string[]) =>
    app.inject({
      method,
      url: `/api/v1${path}`,
      headers: { authorization: `Bearer ${await auth.userToken(`P-${kim.toUpperCase()}`, roller ? { roller } : {})}` },
      ...(payload === undefined ? {} : { payload }),
    });
  const ids = (body: { gorevler: { id: string }[] }) => body.gorevler.map((g) => g.id).sort();

  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: url });
    await admin.connect();
    await admin.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await admin.end();
    await migrate(url!, () => {});
    pool = new CompanyPool({ connectionString: url });
    for (const k of kisiler) {
      await pool.query(`INSERT INTO employees (id, crm_personel_id, ad_soyad) VALUES ($1, $2, $3)`, [id[k], `P-${k.toUpperCase()}`, k]);
    }
    await pool.query(
      `INSERT INTO org_units (id, crm_birim_id, ad, tur, ust_birim_id, yonetici_id) VALUES
         ($1, 'B-DEPT', 'Yazılım', 'DEPARTMAN', NULL, $5), ($2, 'B-A', 'Ekip A', 'EKIP', $1, $6),
         ($3, 'B-B', 'Ekip B', 'EKIP', $1, NULL), ($4, 'B-DEPT2', 'Satış', 'DEPARTMAN', NULL, NULL)`,
      [birim.dept, birim.a, birim.b, birim.dept2, id.mudur, id.lider],
    );
    const uyelik = [["ali", birim.a], ["ayse", birim.a], ["lider", birim.a], ["can", birim.b], ["mudur", birim.dept], ["zeynep", birim.dept2], ["vekil", birim.b]] as const;
    for (const [k, u] of uyelik) {
      await pool.query(`INSERT INTO unit_memberships (employee_id, unit_id, baslangic) VALUES ($1, $2, '2026-01-01')`, [id[k], u]);
    }
    await pool.query(`INSERT INTO projects (id, ad, unit_id) VALUES ($1, 'Portal', $2), ($3, 'Mobil', $4)`, [projeA, birim.a, projeB, birim.b]);
    auth = await createTestAuth();
    app = await buildApp(createDb(pool), { logger: false }, { userAuth: auth.userAuth });
  });

  afterAll(async () => {
    await app?.close();
    await pool?.end();
  });

  const gAli = randomUUID();
  const gAyse = randomUUID();

  it("herkes kendine yalnızca başlıkla görev açar; tekrar gönderim yeni görev açmaz", async () => {
    const res = await call("ali", "POST", "/tasks", { id: gAli, baslik: "Teklif hazırla" });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({
      id: gAli,
      baslik: "Teklif hazırla",
      atanan: { employee_id: id.ali, crm_personel_id: "P-ALI" },
      olusturan: { employee_id: id.ali },
      atandi: false,
      proje: null,
      durum: "ACIK",
      tamamlanma_zamani: null,
      duzenlenebilir: true,
    });
    expect((await call("ali", "POST", "/tasks", { id: gAli, baslik: "Teklif hazırla" })).statusCode).toBe(200);
    expect((await call("can", "POST", "/tasks", { id: gAli, baslik: "Başka" })).statusCode).toBe(409);
    const n = await pool.query(`SELECT count(*)::int AS n FROM tasks WHERE id = $1`, [gAli]);
    expect(n.rows[0].n).toBe(1);
  });

  it("ekip arkadaşına ve başka departmana görev atanamaz", async () => {
    const r1 = await call("ali", "POST", "/tasks", { id: randomUUID(), baslik: "X", atanan_id: id.ayse });
    expect(r1.statusCode).toBe(403);
    const r2 = await call("lider", "POST", "/tasks", { id: randomUUID(), baslik: "X", atanan_id: id.zeynep });
    expect(r2.statusCode).toBe(403);
    expect((await call("lider", "POST", "/tasks", { id: randomUUID(), baslik: "X", atanan_id: randomUUID() })).statusCode).toBe(404);
  });

  it("ekip lideri ekibine atar; proje atananın ekibinden olmalı; atanan bildirim alır, atama denetime yazılır", async () => {
    const yanlis = await call("lider", "POST", "/tasks", { id: randomUUID(), baslik: "X", atanan_id: id.ayse, proje_id: projeB });
    expect(yanlis.statusCode).toBe(400);

    const res = await call("lider", "POST", "/tasks", { id: gAyse, baslik: "Portal girişi", atanan_id: id.ayse, proje_id: projeA, is_turu: "GELISTIRME", crm_musteri_id: "M-1" });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ atandi: true, atanan: { employee_id: id.ayse }, olusturan: { employee_id: id.lider }, proje: { id: projeA, ad: "Portal" }, is_turu: "GELISTIRME" });

    const b = await pool.query(`SELECT tur, baslik, govde, baglanti FROM notifications WHERE alici_id = $1`, [id.ayse]);
    expect(b.rows).toEqual([{ tur: "GOREV", baslik: "Yeni görev: Portal girişi", govde: "lider sana bir görev atadı", baglanti: { ekran: "gorevler", gorev_id: gAyse } }]);
    const d = await pool.query(`SELECT yapan, islem, ayrinti FROM audit_log WHERE hedef = $1`, [gAyse]);
    expect(d.rows).toEqual([{ yapan: id.lider, islem: "GOREV_ATAMA", ayrinti: { atanan: id.ayse, onceki: null, baslik: "Portal girişi" } }]);
    // Kendine açtığı görev için bildirim ve denetim kaydı yok.
    expect((await pool.query(`SELECT count(*)::int AS n FROM audit_log WHERE hedef = $1`, [gAli])).rows[0].n).toBe(0);
  });

  it("görevleri atanan, ekip arkadaşları ve yönetici zinciri görür; başka ekip ve İK görmez", async () => {
    expect(ids((await call("ali", "GET", "/tasks")).json())).toEqual([gAli, gAyse].sort());
    expect(ids((await call("mudur", "GET", "/tasks")).json())).toEqual([gAli, gAyse].sort());
    expect(ids((await call("can", "GET", "/tasks")).json())).toEqual([]);
    expect(ids((await call("ik", "GET", "/tasks", undefined, ["IK"])).json())).toEqual([]);
    // Süzgeçler
    expect(ids((await call("mudur", "GET", `/tasks?atanan_id=${id.ayse}`)).json())).toEqual([gAyse]);
    expect(ids((await call("mudur", "GET", "/tasks?birim=B-B")).json())).toEqual([]);
    expect(ids((await call("mudur", "GET", "/tasks?ara=portal")).json())).toEqual([gAyse]);
    expect(ids((await call("mudur", "GET", `/tasks?proje_id=${projeA}`)).json())).toEqual([gAyse]);
    // Düzenleme yetkisi: ekip arkadaşı göremez, yönetici düzenler.
    const ali = (await call("ali", "GET", "/tasks")).json().gorevler;
    expect(ali.find((g: { id: string }) => g.id === gAyse).duzenlenebilir).toBe(false);
    expect((await call("mudur", "GET", "/tasks")).json().gorevler.every((g: { duzenlenebilir: boolean }) => g.duzenlenebilir)).toBe(true);
  });

  it("ekip arkadaşı düzenleyemez (403), görmeyen 404 alır; atanan tamamlar", async () => {
    expect((await call("ali", "PATCH", `/tasks/${gAyse}`, { baslik: "Değişti" })).statusCode).toBe(403);
    expect((await call("can", "PATCH", `/tasks/${gAyse}`, { baslik: "Değişti" })).statusCode).toBe(404);
    expect((await call("ayse", "PATCH", `/tasks/${gAyse}`, {})).statusCode).toBe(400);

    const done = await call("ayse", "PATCH", `/tasks/${gAyse}`, { durum: "TAMAMLANDI" });
    expect(done.statusCode).toBe(200);
    expect(done.json().durum).toBe("TAMAMLANDI");
    expect(done.json().tamamlanma_zamani).not.toBeNull();
    expect(ids((await call("ayse", "GET", "/tasks")).json())).toEqual([gAli]);
    expect(ids((await call("ayse", "GET", "/tasks?durum=HEPSI")).json())).toEqual([gAli, gAyse].sort());
    const reopen = await call("ayse", "PATCH", `/tasks/${gAyse}`, { durum: "ACIK" });
    expect(reopen.json()).toMatchObject({ durum: "ACIK", tamamlanma_zamani: null });
  });

  it("yeniden atama yalnızca yönetici zinciri; ekip değişince eski proje yeni ekipte yoksa proje de verilir", async () => {
    expect((await call("ayse", "PATCH", `/tasks/${gAyse}`, { atanan_id: id.ali })).statusCode).toBe(403);
    expect((await call("mudur", "PATCH", `/tasks/${gAyse}`, { atanan_id: id.can })).statusCode).toBe(400);
    expect((await call("mudur", "PATCH", `/tasks/${gAyse}`, { atanan_id: id.zeynep, proje_id: null })).statusCode).toBe(403);

    const res = await call("mudur", "PATCH", `/tasks/${gAyse}`, { atanan_id: id.can, proje_id: projeB });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ atanan: { employee_id: id.can }, olusturan: { employee_id: id.lider }, proje: { id: projeB } });
    const b = await pool.query(`SELECT baslik FROM notifications WHERE alici_id = $1 AND tur = 'GOREV'`, [id.can]);
    expect(b.rows).toEqual([{ baslik: "Yeni görev: Portal girişi" }]);
    const d = await pool.query(`SELECT ayrinti FROM audit_log WHERE hedef = $1 AND yapan = $2`, [gAyse, id.mudur]);
    expect(d.rows[0].ayrinti).toMatchObject({ atanan: id.can, onceki: id.ayse });
    // Artık Ekip B'nin görevi: Ali görmez, Can görür.
    expect(ids((await call("ali", "GET", "/tasks")).json())).toEqual([gAli]);
    expect(ids((await call("can", "GET", "/tasks")).json())).toEqual([gAyse]);
  });

  it("sayfalama: açıklar önce, yeniden eskiye; imleç kaldığı yerden devam eder", async () => {
    const yeni = [randomUUID(), randomUUID(), randomUUID()];
    for (const g of yeni) expect((await call("ali", "POST", "/tasks", { id: g, baslik: `Sayfa ${g}` })).statusCode).toBe(201);
    await call("ali", "PATCH", `/tasks/${gAli}`, { durum: "TAMAMLANDI" });
    const all = (await call("ali", "GET", "/tasks?durum=HEPSI")).json().gorevler.map((g: { id: string }) => g.id);
    expect(all.at(-1)).toBe(gAli);
    const p1 = (await call("ali", "GET", "/tasks?durum=HEPSI&limit=2")).json();
    expect(p1.gorevler).toHaveLength(2);
    expect(p1.sonraki).not.toBeNull();
    const p2 = (await call("ali", "GET", `/tasks?durum=HEPSI&limit=2&sonraki=${p1.sonraki}`)).json();
    expect(p2.sonraki).toBeNull();
    expect([...p1.gorevler, ...p2.gorevler].map((g: { id: string }) => g.id)).toEqual(all);
    expect((await call("ali", "GET", "/tasks?sonraki=bozuk")).statusCode).toBe(400);
  });

  it("proje listesini ekibin yönetici zinciri yönetir; üyeler görür; pasif proje seçilemez", async () => {
    const yeni = randomUUID();
    expect((await call("ali", "POST", "/projects", { id: yeni, birim: "B-A", ad: "Raporlama" })).statusCode).toBe(403);
    const res = await call("lider", "POST", "/projects", { id: yeni, birim: "B-A", ad: "Raporlama" });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toEqual({ id: yeni, ad: "Raporlama", aktif: true, birim: { crm_birim_id: "B-A", ad: "Ekip A" }, yonetebilir: true });
    expect((await call("lider", "POST", "/projects", { id: yeni, birim: "B-A", ad: "Raporlama" })).statusCode).toBe(200);
    expect((await call("mudur", "POST", "/projects", { id: randomUUID(), birim: "B-A", ad: "raporlama" })).statusCode).toBe(409);

    const liste = (await call("ali", "GET", "/projects")).json().projeler;
    expect(liste.map((p: { ad: string }) => p.ad)).toEqual(["Portal", "Raporlama"]);
    expect(liste.every((p: { yonetebilir: boolean }) => !p.yonetebilir)).toBe(true);
    expect((await call("can", "GET", "/projects?birim=B-A")).statusCode).toBe(403);
    expect((await call("mudur", "GET", "/projects?birim=B-A")).json().projeler).toHaveLength(2);

    const pasif = await call("lider", "PATCH", `/projects/${yeni}`, { aktif: false });
    expect(pasif.json().aktif).toBe(false);
    expect((await call("ali", "GET", "/projects")).json().projeler.map((p: { ad: string }) => p.ad)).toEqual(["Portal"]);
    expect((await call("ali", "GET", "/projects?pasifler=true")).json().projeler).toHaveLength(2);
    expect((await call("ali", "POST", "/tasks", { id: randomUUID(), baslik: "X", proje_id: yeni })).statusCode).toBe(400);
    expect((await call("ali", "PATCH", `/projects/${yeni}`, { ad: "Y" })).statusCode).toBe(403);
    const d = await pool.query(`SELECT islem FROM audit_log WHERE hedef = $1 ORDER BY id`, [yeni]);
    expect(d.rows.map((r) => r.islem)).toEqual(["PROJE_TANIMI", "PROJE_DEGISIKLIGI"]);
  });

  it("vekil vekalet süresince atar ve projeyi yönetir; iptal edilen vekalet yetki vermez", async () => {
    const vekalet = randomUUID();
    await pool.query(
      `INSERT INTO delegations (id, veren_id, vekil_id, baslangic, bitis) VALUES ($1, $2, $3, now() - interval '1 hour', now() + interval '1 day')`,
      [vekalet, id.lider, id.vekil],
    );
    expect((await call("vekil", "POST", "/tasks", { id: randomUUID(), baslik: "Vekilden", atanan_id: id.ali })).statusCode).toBe(201);
    expect((await call("vekil", "POST", "/projects", { id: randomUUID(), birim: "B-A", ad: "Vekil projesi" })).statusCode).toBe(201);
    await pool.query(`UPDATE delegations SET iptal_zamani = now() WHERE id = $1`, [vekalet]);
    expect((await call("vekil", "POST", "/tasks", { id: randomUUID(), baslik: "Vekilden 2", atanan_id: id.ali })).statusCode).toBe(403);
    expect((await call("vekil", "POST", "/projects", { id: randomUUID(), birim: "B-A", ad: "Vekil projesi 2" })).statusCode).toBe(403);
  });

  it("görevi açan ve atananın birimini kapsayan GOREV_ATA yetkisi olan düzenler ve tamamlar", async () => {
    // Zeynep (Satış) Ekip A'da görev atama yetkisi alır: Ekip A'ya atar, Ekip A üyelerinin görevlerini düzenler ve tamamlar.
    await pool.query(`INSERT INTO permission_assignments (employee_id, yetki, birim_id) VALUES ($1, 'GOREV_ATA', $2)`, [id.zeynep, birim.a]);
    const gZ = randomUUID();
    const atama = await call("zeynep", "POST", "/tasks", { id: gZ, baslik: "Koordinasyon", atanan_id: id.ali });
    expect(atama.statusCode).toBe(201);
    expect(atama.json().duzenlenebilir).toBe(true);
    const gKendi = randomUUID();
    expect((await call("ali", "POST", "/tasks", { id: gKendi, baslik: "Alinin işi" })).statusCode).toBe(201);
    const tamam = await call("zeynep", "PATCH", `/tasks/${gKendi}`, { durum: "TAMAMLANDI", baslik: "Alinin işi (gözden geçirildi)" });
    expect(tamam.statusCode).toBe(200);
    expect(tamam.json()).toMatchObject({ durum: "TAMAMLANDI", baslik: "Alinin işi (gözden geçirildi)", duzenlenebilir: true });
    // Kapsam dışındaki birimin (Ekip B) görevi düzenlenemez (görmediği için 404).
    const gCan = randomUUID();
    expect((await call("can", "POST", "/tasks", { id: gCan, baslik: "Canın işi" })).statusCode).toBe(201);
    expect((await call("zeynep", "PATCH", `/tasks/${gCan}`, { durum: "TAMAMLANDI" })).statusCode).toBe(404);

    // Yetki kalkınca açtığı görevi yine düzenler; yeniden atama yine atama yetkisi ister; açmadığını düzenleyemez.
    await pool.query(`DELETE FROM permission_assignments WHERE employee_id = $1`, [id.zeynep]);
    const duzelt = await call("zeynep", "PATCH", `/tasks/${gZ}`, { baslik: "Koordinasyon toplantısı" });
    expect(duzelt.statusCode).toBe(200);
    expect(duzelt.json()).toMatchObject({ baslik: "Koordinasyon toplantısı", duzenlenebilir: true });
    expect((await call("zeynep", "GET", "/tasks")).json().gorevler).toEqual([expect.objectContaining({ id: gZ, duzenlenebilir: true })]);
    expect((await call("zeynep", "PATCH", `/tasks/${gZ}`, { atanan_id: id.ayse })).statusCode).toBe(403);
    expect((await call("zeynep", "PATCH", `/tasks/${gKendi}`, { durum: "ACIK" })).statusCode).toBe(404);
  });

  it("çalışanın iptal ettiği görev listelenmez, düzenlenmez, kimliği yeniden kullanılamaz", async () => {
    const g = randomUUID();
    expect((await call("ali", "POST", "/tasks", { id: g, baslik: "Vazgeçilen iş" })).statusCode).toBe(201);
    await pool.query(`UPDATE tasks SET durum = 'IPTAL' WHERE id = $1`, [g]);
    expect(ids((await call("ali", "GET", "/tasks?durum=HEPSI")).json())).not.toContain(g);
    expect(ids((await call("mudur", "GET", "/tasks?durum=HEPSI")).json())).not.toContain(g);
    expect((await call("ali", "PATCH", `/tasks/${g}`, { durum: "ACIK" })).statusCode).toBe(404);
    expect((await call("mudur", "PATCH", `/tasks/${g}`, { baslik: "x" })).statusCode).toBe(404);
    expect((await call("ali", "POST", "/tasks", { id: g, baslik: "Vazgeçilen iş" })).statusCode).toBe(409);
  });
});
