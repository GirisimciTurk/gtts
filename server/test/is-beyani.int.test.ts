/**
 * SynergyHub 4. aşama (0050_is_beyani.sql): story point, serbest uzmanın haftalık iş beyanı ve Açık Görev
 * Pazarı. Kartın puanını atanan belirlemez; beyan yalnızca kendi kartına, hafta gönderilince Pod Liderinin
 * (yönetici zinciri; Açık Görev kartında yayımlayan) kuyruğuna düşer. Teslim fikri mülkiyet devri ister,
 * onaylanınca kartı tamamlar ve puanı kilitler. TEST_DATABASE_URL tanımlı değilse atlanır; veritabanı sıfırlanır.
 */
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { IP_DEVRI_SURUM, IP_IS_SOZLESMESI } from "@gtts/api";
import { buildApp } from "../src/app.js";
import { CompanyPool, createDb } from "../src/db/client.js";
import { migrate } from "../src/db/migrate.js";
import { businessDayOf } from "../src/compute/tz.js";
import { payoutSources } from "../src/payouts.js";
import { appRolePool } from "./helpers/app-role.js";
import { createTestAuth, type TestAuth } from "./helpers/auth.js";

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)("İş beyanı ve Açık Görev Pazarı (SynergyHub 4. aşama)", () => {
  let pool: pg.Pool;
  let appPool: pg.Pool;
  let db: ReturnType<typeof createDb>;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let auth: TestAuth;
  const id = { lider: randomUUID(), lider2: randomUUID(), ayse: randomUUID(), john: randomUUID(), jan: randomUUID(), yalniz: randomUUID() };
  const birim = { pod1: randomUUID(), pod2: randomUUID() };
  const hafta = { john: "", jan: "" };

  const call = async (kim: string, method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", path: string, payload?: unknown) =>
    app.inject({
      method,
      url: `/api/v1${path}`,
      headers: { authorization: `Bearer ${await auth.userToken(kim)}` },
      ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
    });
  const gorev = async (kim: string, baslik: string, ek: Record<string, unknown> = {}) => {
    const r = await call(kim, "POST", "/tasks", { id: randomUUID(), baslik, ...ek });
    expect(r.statusCode, r.body).toBe(201);
    return r.json().id as string;
  };
  const beyan = (kim: string, task_id: string, h: string, ek: Record<string, unknown> = {}) =>
    call(kim, "POST", "/me/declarations", { task_id, hafta: h, dakika: 60, ...ek });
  const haftaEkle = (h: string, n: number) => {
    const d = new Date(`${h}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() + 7 * n);
    return d.toISOString().slice(0, 10);
  };
  const bildirimler = async (alici: string, tur: string) =>
    (await pool.query(`SELECT baslik, govde, baglanti FROM notifications WHERE alici_id = $1 AND tur = $2 ORDER BY sira`, [alici, tur])).rows;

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
         ($1, 'P-LIDER', 'Leyla Lider', 'lider@firma.test', 'İstanbul', 'Europe/Istanbul', 'TAM_ZAMANLI', true, '2020-01-06'),
         ($2, 'P-LIDER2', 'Lars Lider', 'lider2@firma.test', 'Berlin', 'Europe/Berlin', 'TAM_ZAMANLI', true, '2020-01-06'),
         ($3, 'P-AYSE', 'Ayşe', 'ayse@firma.test', 'Ankara', 'Europe/Istanbul', 'TAM_ZAMANLI', true, '2020-01-06'),
         ($4, 'P-JOHN', 'John', 'john@firma.test', 'Boston', 'America/New_York', 'SERBEST', true, '2020-01-06'),
         ($5, 'P-JAN', 'Jan', 'jan@firma.test', 'Berlin', 'Europe/Berlin', 'SERBEST', true, '2020-01-06'),
         ($6, 'P-YALNIZ', 'Yalnız', 'yalniz@firma.test', 'Boston', 'America/New_York', 'SERBEST', true, '2020-01-06')`,
      [id.lider, id.lider2, id.ayse, id.john, id.jan, id.yalniz],
    );
    await pool.query(
      `INSERT INTO org_units (id, crm_birim_id, ad, tur, ust_birim_id, yonetici_id) VALUES
         ($1, 'B-POD1', 'Yazılım Pod', 'EKIP', NULL, $3), ($2, 'B-POD2', 'Tasarım Pod', 'EKIP', NULL, $4)`,
      [birim.pod1, birim.pod2, id.lider, id.lider2],
    );
    for (const [k, u] of [["ayse", birim.pod1], ["john", birim.pod1], ["jan", birim.pod2]] as const) {
      await pool.query(`INSERT INTO unit_memberships (employee_id, unit_id, baslangic) VALUES ($1, $2, '2020-01-06')`, [id[k], u]);
    }
    const h = async (tz: string) => (await pool.query(`SELECT date_trunc('week', now() AT TIME ZONE $1)::date::text AS h`, [tz])).rows[0].h as string;
    hafta.john = await h("America/New_York");
    hafta.jan = await h("Europe/Berlin");
    auth = await createTestAuth();
    app = await buildApp(db, { logger: false }, { userAuth: auth.userAuth, agentAuth: auth.agentAuth });
  });

  afterAll(async () => {
    await app?.close();
    await appPool?.end();
    await pool?.end();
  });

  it("story point: kartın puanını atanan belirlemez; atayan belirler ve değiştirir", async () => {
    const kendi = await call("P-JOHN", "POST", "/tasks", { id: randomUUID(), baslik: "Kendi işim", story_point: 13 });
    expect(kendi.statusCode).toBe(403);
    expect(kendi.json().hata).toBe("Kartın story point'ini atanan kişi belirlemez");

    const t = await gorev("P-LIDER", "Giriş ekranını yenile", { atanan_id: id.john, story_point: 5 });
    const liste = await call("P-JOHN", "GET", "/tasks");
    expect(liste.json().gorevler.find((g: { id: string }) => g.id === t)).toMatchObject({ story_point: 5, acik_gorev_id: null, teslim_onaylandi: false });
    expect((await call("P-JOHN", "PATCH", `/tasks/${t}`, { story_point: 8 })).statusCode).toBe(403);
    // Atanan başlığı değiştirebilir; puanı aynı gönderirse değişiklik sayılmaz.
    expect((await call("P-JOHN", "PATCH", `/tasks/${t}`, { baslik: "Giriş ekranını yenile (v2)", story_point: 5 })).statusCode).toBe(200);
    const p = await call("P-LIDER", "PATCH", `/tasks/${t}`, { story_point: 8 });
    expect(p.statusCode, p.body).toBe(200);
    expect(p.json().story_point).toBe(8);
  });

  it("iş beyanı: yalnızca serbest uzman, kendi kartına; taslak gönderilince Pod Liderine düşer, teslim onayı kartı tamamlar", async () => {
    const t = await gorev("P-LIDER", "Ödeme formu", { atanan_id: id.john, story_point: 3 });
    const baskasinin = await gorev("P-LIDER", "Ayşe'nin işi", { atanan_id: id.ayse });

    const tam = await call("P-AYSE", "GET", "/me/declarations");
    expect(tam.statusCode).toBe(403);
    const bos = await call("P-JOHN", "GET", "/me/declarations");
    expect(bos.statusCode, bos.body).toBe(200);
    expect(bos.json()).toMatchObject({ hafta: hafta.john, bu_hafta: hafta.john, yazilabilir: true, beyanlar: [], ip_devri: { surum: IP_DEVRI_SURUM } });
    expect(bos.json().kartlar.map((k: { id: string }) => k.id)).toContain(t);

    expect((await beyan("P-JOHN", baskasinin, hafta.john)).json().hata).toBe("Beyan yalnızca sana atanmış bir karta yazılır");
    expect((await beyan("P-JOHN", t, haftaEkle(hafta.john, 1))).statusCode).toBe(400);
    expect((await beyan("P-JOHN", t, haftaEkle(hafta.john, -5))).statusCode).toBe(400);
    expect((await beyan("P-JOHN", t, hafta.john, { dakika: 0 })).statusCode).toBe(400);

    const ilk = await beyan("P-JOHN", t, hafta.john, { dakika: 120, not_metni: "Form ve doğrulama" });
    expect(ilk.statusCode, ilk.body).toBe(201);
    expect(ilk.json()).toMatchObject({ durum: "TASLAK", dakika: 120, teslim: false, ip_devri_surum: null, gorev: { id: t, story_point: 3 } });
    const teslimIpsiz = await beyan("P-JOHN", t, hafta.john, { dakika: 180, teslim: true });
    expect(teslimIpsiz.json().hata).toBe("Teslim için fikri mülkiyet devrini onaylamalısın");
    const ikinci = await beyan("P-JOHN", t, hafta.john, { dakika: 180, teslim: true, ip_devri_surum: IP_DEVRI_SURUM });
    expect(ikinci.statusCode, ikinci.body).toBe(200);
    expect(ikinci.json()).toMatchObject({ id: ilk.json().id, dakika: 180, teslim: true, ip_devri_surum: IP_DEVRI_SURUM, durum: "TASLAK" });
    expect(ikinci.json().ip_devri_zamani).not.toBeNull();

    // Taslak kuyruğa düşmez.
    expect((await call("P-LIDER", "GET", "/declarations")).json().beyanlar).toEqual([]);
    const g = await call("P-JOHN", "POST", "/me/declarations/submit", { hafta: hafta.john });
    expect(g.statusCode, g.body).toBe(200);
    expect(g.json()).toEqual({ gonderilen: 1 });
    expect((await call("P-JOHN", "POST", "/me/declarations/submit", { hafta: hafta.john })).json().hata).toBe("Gönderilecek taslak beyan yok");
    expect(await bildirimler(id.lider, "BEYAN")).toEqual([
      { baslik: `İş beyanı: John, ${hafta.john} haftası`, govde: "1 kart, toplam 3 saat; onayını bekliyor", baglanti: { ekran: "onaylar" } },
    ]);
    expect(await bildirimler(id.lider2, "BEYAN")).toEqual([]);

    const kuyruk = await call("P-LIDER", "GET", "/declarations");
    expect(kuyruk.json().beyanlar).toMatchObject([{ id: ilk.json().id, durum: "BEKLIYOR", karar_verebilir: true, calisan: { employee_id: id.john, sehir: "Boston" } }]);
    expect((await call("P-LIDER2", "GET", "/declarations")).json().beyanlar).toEqual([]);
    expect((await call("P-AYSE", "GET", "/declarations")).json().beyanlar).toEqual([]);

    const d = ilk.json().id as string;
    expect((await call("P-LIDER2", "POST", `/declarations/${d}/decision`, { karar: "ONAYLA" })).statusCode).toBe(404);
    expect((await call("P-JOHN", "POST", `/declarations/${d}/decision`, { karar: "ONAYLA" })).json().hata).toBe("Kendi beyanına karar veremezsin");
    const onay = await call("P-LIDER", "POST", `/declarations/${d}/decision`, { karar: "ONAYLA" });
    expect(onay.statusCode, onay.body).toBe(200);
    expect(onay.json()).toMatchObject({ durum: "ONAYLANDI", story_point: 3, karar_veren: { employee_id: id.lider }, karar_verebilir: false });
    expect((await pool.query(`SELECT durum FROM tasks WHERE id = $1`, [t])).rows[0].durum).toBe("TAMAMLANDI");
    expect((await pool.query(`SELECT ayrinti FROM audit_log WHERE islem = 'BEYAN_ONAY' AND hedef = $1`, [`work_declaration:${d}`])).rows).toEqual([
      { ayrinti: { employee_id: id.john, hafta: hafta.john, dakika: 180, teslim: true, story_point: 3 } },
    ]);
    // Tam zamanlı kartta teslim kupa vermez.
    expect(Number((await pool.query(`SELECT count(*) FROM recognitions`)).rows[0].count)).toBe(0);

    // Onaylanan beyan ve puan kilitli.
    expect((await call("P-LIDER", "PATCH", `/tasks/${t}`, { story_point: 5 })).json().hata).toBe("Teslimi onaylanan kartın story point'i değişmez");
    expect((await beyan("P-JOHN", t, hafta.john)).json().hata).toBe("Bu kartın teslimi onaylandı; yeni beyan yazılmaz");
    // Teslimden önceki haftanın reddedilen saat beyanı teslimden sonra da düzeltilip gönderilir (yeni hafta açılmaz).
    const gecen = haftaEkle(hafta.john, -1);
    const reddedilen = (await pool.query(
      `INSERT INTO work_declarations (id, employee_id, task_id, hafta, dakika, durum, gonderme_zamani, karar_veren_id, karar_zamani, red_gerekcesi)
       VALUES (gen_random_uuid(), $1, $2, $3, 600, 'REDDEDILDI', now(), $4, now(), 'Fazla') RETURNING id`,
      [id.john, t, gecen, id.lider],
    )).rows[0].id as string;
    const duzeltme = await beyan("P-JOHN", t, gecen, { dakika: 240 });
    expect(duzeltme.statusCode, duzeltme.body).toBe(200);
    expect(duzeltme.json()).toMatchObject({ id: reddedilen, durum: "TASLAK", dakika: 240 });
    expect((await beyan("P-JOHN", t, gecen, { teslim: true, ip_devri_surum: IP_DEVRI_SURUM })).json().hata).toBe("Bu kartın teslimi onaylandı; yeni beyan yazılmaz");
    expect((await beyan("P-JOHN", t, haftaEkle(hafta.john, -2))).json().hata).toBe("Bu kartın teslimi onaylandı; yeni beyan yazılmaz");
    expect((await call("P-JOHN", "DELETE", `/me/declarations/${reddedilen}`)).statusCode).toBe(204);
    expect((await call("P-JOHN", "DELETE", `/me/declarations/${d}`)).json().hata).toBe("Onaylanan beyan silinmez");
    await expect(pool.query(`UPDATE work_declarations SET dakika = 999 WHERE id = $1`, [d])).rejects.toThrow(/Onaylanan iş beyanı değişmez/);
    expect((await call("P-JOHN", "GET", "/me/declarations")).json().kartlar.map((k: { id: string }) => k.id)).not.toContain(t);
  });

  it("ret gerekçelidir ve serbest uzmana bildirilir; düzeltilen beyan yeniden gönderilir, toplu onay ya hep ya hiç", async () => {
    const t = await gorev("P-LIDER", "API belgesi", { atanan_id: id.john });
    const t2 = await gorev("P-LIDER", "Hata ayıklama", { atanan_id: id.john });
    const d = (await beyan("P-JOHN", t, hafta.john, { dakika: 600 })).json().id as string;
    // Bildirimde ondalık Türkçe yazılır: 10 saat 30 dakika → "10,5 saat".
    const t3 = await gorev("P-LIDER", "Kod incelemesi", { atanan_id: id.john });
    const d3 = (await beyan("P-JOHN", t3, haftaEkle(hafta.john, -1), { dakika: 630 })).json().id as string;
    await call("P-JOHN", "POST", "/me/declarations/submit", { hafta: haftaEkle(hafta.john, -1) });
    expect((await bildirimler(id.lider, "BEYAN")).at(-1)).toMatchObject({ govde: "1 kart, toplam 10,5 saat; onayını bekliyor" });
    expect((await call("P-LIDER", "POST", `/declarations/${d3}/decision`, { karar: "ONAYLA" })).statusCode).toBe(200);
    const d2 = (await beyan("P-JOHN", t2, hafta.john, { dakika: 30 })).json().id as string;
    expect((await call("P-JOHN", "POST", "/me/declarations/submit", { hafta: hafta.john })).json()).toEqual({ gonderilen: 2 });

    expect((await call("P-LIDER", "POST", `/declarations/${d}/decision`, { karar: "REDDET" })).statusCode).toBe(400);
    const red = await call("P-LIDER", "POST", `/declarations/${d}/decision`, { karar: "REDDET", gerekce: "10 saat fazla; kartta 4 saatlik iş var" });
    expect(red.statusCode, red.body).toBe(200);
    expect(red.json()).toMatchObject({ durum: "REDDEDILDI", red_gerekcesi: "10 saat fazla; kartta 4 saatlik iş var" });
    expect(await bildirimler(id.john, "BEYAN")).toEqual([
      { baslik: "Beyan reddedildi: API belgesi", govde: "Leyla Lider: 10 saat fazla; kartta 4 saatlik iş var", baglanti: { ekran: "beyan", hafta: hafta.john } },
    ]);

    const duzelt = await beyan("P-JOHN", t, hafta.john, { dakika: 240 });
    expect(duzelt.json()).toMatchObject({ id: d, durum: "TASLAK", karar_veren: null, red_gerekcesi: null, gonderme_zamani: null });
    expect((await call("P-JOHN", "POST", "/me/declarations/submit", { hafta: hafta.john })).json()).toEqual({ gonderilen: 1 });

    // Onaylanmış bir beyan karışınca hiçbiri onaylanmaz.
    const onayli = (await pool.query(`SELECT id FROM work_declarations WHERE durum = 'ONAYLANDI' LIMIT 1`)).rows[0].id;
    const karisik = await call("P-LIDER", "POST", "/declarations/approve", { ids: [d, d2, onayli] });
    expect(karisik.statusCode).toBe(409);
    expect((await pool.query(`SELECT count(*) FROM work_declarations WHERE id = ANY($1) AND durum = 'BEKLIYOR'`, [[d, d2]])).rows[0].count).toBe("2");
    const toplu = await call("P-LIDER", "POST", "/declarations/approve", { ids: [d, d2] });
    expect(toplu.statusCode, toplu.body).toBe(200);
    expect(toplu.json()).toEqual({ onaylanan: 2 });
    // Saat beyanı kartı tamamlamaz.
    expect((await pool.query(`SELECT durum FROM tasks WHERE id = $1`, [t])).rows[0].durum).toBe("ACIK");
    // Düzeltilen beyanın eski reddi silinir: Leyla'nın kararları önceki teslim, geçen haftanın beyanı ve bu iki onay.
    expect((await call("P-LIDER", "GET", "/declarations?durum=KARARLI")).json().beyanlar.length).toBe(4);
  });

  it("Açık Görev Pazarı: Pod Lideri yayımlar, serbest uzman üstlenir; teslim yayımlayana düşer, onayda Açık Görev Kupası", async () => {
    const ilanId = randomUUID();
    const ilan = { id: ilanId, baslik: "Ödeme sağlayıcısı entegrasyonu", aciklama: "Acil", story_point: 5, odul: 150.5, para_birimi: "USD" };
    expect((await call("P-JOHN", "POST", "/bounties", ilan)).json().hata).toBe("Açık görevi yalnızca Pod Liderleri yayımlar");
    expect((await call("P-AYSE", "POST", "/bounties", ilan)).statusCode).toBe(403);
    expect((await call("P-LIDER2", "POST", "/bounties", { ...ilan, son_tarih: "2020-01-01" })).statusCode).toBe(400);
    const y = await call("P-LIDER2", "POST", "/bounties", ilan);
    expect(y.statusCode, y.body).toBe(201);
    expect(y.json()).toMatchObject({ durum: "ACIK", odul: 150.5, para_birimi: "USD", yayimladim: true, ustlenebilir: false, alan: null });
    expect((await call("P-LIDER2", "POST", "/bounties", ilan)).statusCode).toBe(200);
    expect((await pool.query(`SELECT count(*) FROM audit_log WHERE islem = 'ACIK_GOREV_YAYINLA'`)).rows[0].count).toBe("1");

    const johnListe = (await call("P-JOHN", "GET", "/bounties")).json();
    expect(johnListe.yayimlayabilir).toBe(false);
    expect(johnListe.ilanlar).toMatchObject([{ id: ilanId, ustlenebilir: true, yayimlayan: { employee_id: id.lider2, sehir: "Berlin" } }]);
    // Tam zamanlı da üstlenir (12 Aralık 2026); yayımlayan kendi ilanını üstlenmez.
    expect((await call("P-LIDER", "GET", "/bounties")).json()).toMatchObject({ yayimlayabilir: true, ilanlar: [{ ustlenebilir: true }] });
    expect((await call("P-AYSE", "GET", "/bounties")).json().ilanlar).toMatchObject([{ ustlenebilir: true }]);
    expect((await call("P-LIDER2", "POST", `/bounties/${ilanId}/claim`)).json().hata).toBe("Kendi yayımladığın işi üstlenemezsin");
    const al = await call("P-JOHN", "POST", `/bounties/${ilanId}/claim`);
    expect(al.statusCode, al.body).toBe(200);
    expect(al.json()).toMatchObject({ durum: "ALINDI", benim: true, alan: { employee_id: id.john } });
    const kart = al.json().task_id as string;
    // Kart elle tamamlanmaz (story point primi teslimsiz alınmasın): ne üstlenen ne yayımlayan.
    for (const kim of ["P-JOHN", "P-LIDER2"]) {
      const t = await call(kim, "PATCH", `/tasks/${kart}`, { durum: "TAMAMLANDI" });
      expect(t.statusCode, t.body).toBe(409);
    }
    expect((await pool.query(`SELECT atanan_id, olusturan_id, story_point, baslik FROM tasks WHERE id = $1`, [kart])).rows[0]).toEqual({
      atanan_id: id.john,
      olusturan_id: id.lider2,
      story_point: 5,
      baslik: ilan.baslik,
    });
    expect((await call("P-JAN", "POST", `/bounties/${ilanId}/claim`)).json().hata).toBe("Bu işi başka biri üstlendi");
    expect((await call("P-JOHN", "POST", `/bounties/${ilanId}/claim`)).json().hata).toBe("Bu işi zaten üstlendin");
    expect(await bildirimler(id.lider2, "GOREV")).toMatchObject([{ baslik: `Açık görev üstlenildi: ${ilan.baslik}`, govde: "John bu işi üstlendi" }]);
    expect((await call("P-JOHN", "GET", "/bounties?liste=BENIM")).json().ilanlar.map((b: { id: string }) => b.id)).toEqual([ilanId]);
    expect((await call("P-JOHN", "GET", "/bounties")).json().ilanlar).toEqual([]);

    // Kartın puanı ve ataması ilandan gelir.
    expect((await call("P-LIDER2", "PATCH", `/tasks/${kart}`, { story_point: 8 })).json().hata).toBe("Açık Görev kartının story point'i ilandan gelir; değişmez");
    expect((await call("P-LIDER2", "PATCH", `/tasks/${kart}`, { atanan_id: id.jan })).statusCode).toBe(409);

    // Teslim yayımlayanın kuyruğuna düşer; kişinin yöneticisi görür ama karar veremez.
    await beyan("P-JOHN", kart, hafta.john, { dakika: 300, teslim: true, ip_devri_surum: IP_DEVRI_SURUM });
    await call("P-JOHN", "POST", "/me/declarations/submit", { hafta: hafta.john });
    const bildirim = await bildirimler(id.lider2, "BEYAN");
    expect(bildirim).toMatchObject([{ govde: "1 kart, toplam 5 saat; onayını bekliyor" }]);
    expect((await call("P-LIDER", "GET", "/declarations")).json().beyanlar).toEqual([]);
    const kuyruk = (await call("P-LIDER2", "GET", "/declarations")).json().beyanlar;
    expect(kuyruk).toMatchObject([{ gorev: { id: kart, acik_gorev_id: ilanId, story_point: 5 }, teslim: true, karar_verebilir: true }]);
    const d = kuyruk[0].id as string;
    expect((await call("P-LIDER", "POST", `/declarations/${d}/decision`, { karar: "ONAYLA" })).statusCode).toBe(403);
    expect((await call("P-JOHN", "GET", "/bounties?liste=BENIM")).json().ilanlar[0].durum).toBe("TESLIM_BEKLIYOR");
    expect((await call("P-JOHN", "POST", `/bounties/${ilanId}/release`)).json().hata).toBe("Teslimi beyan edilen işten vazgeçilmez");
    expect((await call("P-LIDER2", "POST", `/bounties/${ilanId}/cancel`)).statusCode).toBe(409);

    const onay = await call("P-LIDER2", "POST", `/declarations/${d}/decision`, { karar: "ONAYLA" });
    expect(onay.statusCode, onay.body).toBe(200);
    expect((await pool.query(`SELECT kupa, puan, kaynak, veren_id FROM recognitions WHERE alan_id = $1`, [id.john])).rows).toEqual([
      { kupa: "ACIK_GOREV", puan: 20, kaynak: `bounty:${ilanId}`, veren_id: null },
    ]);
    expect((await call("P-JOHN", "GET", "/bounties?liste=BENIM")).json().ilanlar[0].durum).toBe("TAMAMLANDI");
    expect((await pool.query(`SELECT durum FROM tasks WHERE id = $1`, [kart])).rows[0].durum).toBe("TAMAMLANDI");
  });

  it("vazgeçme ilanı yeniden açar, iptal kartı kapatır ve üstlenene bildirilir", async () => {
    const ilanId = randomUUID();
    expect((await call("P-LIDER", "POST", "/bounties", { id: ilanId, baslik: "Logo varyasyonları", story_point: 2, odul: 80, para_birimi: "EUR" })).statusCode).toBe(201);
    const ilk = (await call("P-JAN", "POST", `/bounties/${ilanId}/claim`)).json().task_id as string;
    const bekleyen = (await beyan("P-JAN", ilk, hafta.jan, { dakika: 45 })).json().id as string;
    expect((await call("P-JOHN", "POST", `/bounties/${ilanId}/release`)).json().hata).toBe("Yalnızca işi üstlenen vazgeçebilir");
    // Onay bekleyen saat beyanı varken ilan ne bırakılır ne iptal edilir (beyan karar verecek kimsesiz kalırdı).
    expect((await call("P-JAN", "POST", "/me/declarations/submit", { hafta: hafta.jan })).json()).toEqual({ gonderilen: 1 });
    const BEKLEYEN = "Bu işin onay bekleyen saat beyanı var: önce yayımlayan karar vermeli ya da üstlenen beyanı geri çekmeli";
    expect((await call("P-JAN", "POST", `/bounties/${ilanId}/release`)).json().hata).toBe(BEKLEYEN);
    expect((await call("P-LIDER", "POST", `/bounties/${ilanId}/cancel`)).json().hata).toBe(BEKLEYEN);
    expect((await call("P-JAN", "DELETE", `/me/declarations/${bekleyen}`)).statusCode).toBe(204);
    await beyan("P-JAN", ilk, hafta.jan, { dakika: 45 });
    const birak = await call("P-JAN", "POST", `/bounties/${ilanId}/release`);
    expect(birak.statusCode, birak.body).toBe(200);
    expect(birak.json()).toMatchObject({ durum: "ACIK", alan: null, task_id: null, benim: false });
    expect((await pool.query(`SELECT durum FROM tasks WHERE id = $1`, [ilk])).rows[0].durum).toBe("IPTAL");
    expect((await pool.query(`SELECT count(*) FROM work_declarations WHERE task_id = $1`, [ilk])).rows[0].count).toBe("0");
    expect((await call("P-JAN", "GET", "/me/declarations")).json().kartlar.map((k: { id: string }) => k.id)).not.toContain(ilk);

    const ikinci = (await call("P-JOHN", "POST", `/bounties/${ilanId}/claim`)).json().task_id as string;
    expect((await call("P-LIDER2", "POST", `/bounties/${ilanId}/cancel`)).json().hata).toBe("İlanı yalnızca yayımlayan iptal eder");
    const iptal = await call("P-LIDER", "POST", `/bounties/${ilanId}/cancel`);
    expect(iptal.statusCode, iptal.body).toBe(200);
    expect(iptal.json()).toMatchObject({ durum: "IPTAL", alan: { employee_id: id.john } });
    expect((await pool.query(`SELECT durum FROM tasks WHERE id = $1`, [ikinci])).rows[0].durum).toBe("IPTAL");
    expect(await bildirimler(id.john, "GOREV")).toContainEqual({
      baslik: "Açık görev iptal edildi: Logo varyasyonları",
      govde: "İlanı yayımlayan bu işi iptal etti",
      baglanti: { ekran: "pazar" },
    });
    expect((await call("P-LIDER", "POST", `/bounties/${ilanId}/cancel`)).json().hata).toBe("İlan zaten iptal edildi");
    expect((await call("P-JAN", "POST", `/bounties/${ilanId}/claim`)).json().hata).toBe("İlan iptal edildi");
    expect((await beyan("P-JOHN", ikinci, hafta.john)).json().hata).toBe("İptal edilen karta beyan yazılmaz");
  });

  it("tam zamanlı da üstlenir: kartı işaretlemek ya da “Teslim et” teslim eder, yayımlayan onaylayınca kart tamamlanır", async () => {
    const ilanId = randomUUID();
    const ilan = { id: ilanId, baslik: "Fatura PDF şablonunu yenile", story_point: 3, odul: 2000, para_birimi: "TRY" };
    expect((await call("P-LIDER", "POST", "/bounties", ilan)).statusCode).toBe(201);
    const al = await call("P-AYSE", "POST", `/bounties/${ilanId}/claim`);
    expect(al.statusCode, al.body).toBe(200);
    expect(al.json()).toMatchObject({ durum: "ALINDI", benim: true, alan: { employee_id: id.ayse } });
    const kart = al.json().task_id as string;
    const gun = businessDayOf(new Date(), "Europe/Istanbul");
    const is = async () => {
      const w = await call("P-AYSE", "GET", `/me/day/${gun}/work`);
      expect(w.statusCode, w.body).toBe(200);
      return w.json().isler.find((i: { task_id: string }) => i.task_id === kart);
    };
    const durum = async () => (await call("P-AYSE", "GET", "/bounties?liste=BENIM")).json().ilanlar.find((b: { id: string }) => b.id === ilanId).durum;
    const isaretle = (tamamlandi: boolean) => call("P-AYSE", "PUT", `/me/day/${gun}/work/${kart}`, { tamamlandi });

    // Kart açık işlerden bugüne alınır; Açık Görev kartı olarak görünür.
    expect((await call("P-AYSE", "POST", `/me/day/${gun}/work/${kart}`)).statusCode).toBe(200);
    expect(await is()).toMatchObject({ acik_gorev: true, teslim: null, tamamlandi: false });

    // Yapıldı işareti teslim eder: kart açık kalır, teslim yayımlayanın onayına düşer.
    const t1 = await isaretle(true);
    expect(t1.statusCode, t1.body).toBe(200);
    expect(await is()).toMatchObject({ tamamlandi: true, teslim: "BEKLIYOR" });
    expect(await durum()).toBe("TESLIM_BEKLIYOR");
    expect((await pool.query(`SELECT durum FROM tasks WHERE id = $1`, [kart])).rows[0].durum).toBe("ACIK");
    expect((await pool.query(`SELECT dakika, teslim, ip_devri_surum, durum FROM work_declarations WHERE task_id = $1`, [kart])).rows).toEqual([
      { dakika: 0, teslim: true, ip_devri_surum: IP_IS_SOZLESMESI, durum: "BEKLIYOR" },
    ]);
    expect((await bildirimler(id.lider, "BEYAN")).at(-1)).toEqual({
      baslik: `Açık görev teslim edildi: ${ilan.baslik}`,
      govde: "Ayşe bu işi teslim etti; onayını bekliyor",
      baglanti: { ekran: "onaylar" },
    });

    // İşareti kaldırmak onay bekleyen teslimi geri çeker.
    expect((await isaretle(false)).statusCode).toBe(200);
    expect(await is()).toMatchObject({ tamamlandi: false, teslim: null });
    expect(await durum()).toBe("ALINDI");

    // Ret: işaret kalkar, iş yeniden teslim edilir; bildirim Pazar'a götürür.
    await isaretle(true);
    let kuyruk = (await call("P-LIDER", "GET", "/declarations")).json().beyanlar;
    expect(kuyruk).toMatchObject([{ gorev: { id: kart, acik_gorev_id: ilanId }, teslim: true, dakika: 0, karar_verebilir: true }]);
    const ret = await call("P-LIDER", "POST", `/declarations/${kuyruk[0].id}/decision`, { karar: "REDDET", gerekce: "Logo eksik" });
    expect(ret.statusCode, ret.body).toBe(200);
    expect(await is()).toMatchObject({ tamamlandi: false, teslim: "REDDEDILDI" });
    expect((await bildirimler(id.ayse, "BEYAN")).at(-1)).toMatchObject({ govde: "Leyla Lider: Logo eksik", baglanti: { ekran: "pazar" } });

    // “Teslim et” ve “Teslimi geri çek” (Pazar); ikinci teslim bir şey değiştirmez.
    expect((await call("P-JOHN", "POST", `/bounties/${ilanId}/deliver`)).json().hata).toBe("Yalnızca işi üstlenen teslim eder");
    const tes = await call("P-AYSE", "POST", `/bounties/${ilanId}/deliver`);
    expect(tes.statusCode, tes.body).toBe(200);
    expect(tes.json().durum).toBe("TESLIM_BEKLIYOR");
    expect((await call("P-AYSE", "POST", `/bounties/${ilanId}/deliver`)).statusCode).toBe(200);
    expect((await pool.query(`SELECT count(*) FROM work_declarations WHERE task_id = $1`, [kart])).rows[0].count).toBe("1");
    expect((await call("P-AYSE", "POST", `/bounties/${ilanId}/withdraw`)).json().durum).toBe("ALINDI");
    expect((await call("P-AYSE", "POST", `/bounties/${ilanId}/release`)).statusCode).toBe(200);
    expect((await call("P-AYSE", "POST", `/bounties/${ilanId}/claim`)).statusCode).toBe(200);
    const kart2 = (await call("P-AYSE", "GET", "/bounties?liste=BENIM")).json().ilanlar.find((b: { id: string }) => b.id === ilanId).task_id;
    expect((await call("P-AYSE", "POST", `/bounties/${ilanId}/deliver`)).json().durum).toBe("TESLIM_BEKLIYOR");

    // Onay: kart tamamlanır, Açık Görev Kupası verilir, ödül tam zamanlının hakedişine (performans primi) girer.
    kuyruk = (await call("P-LIDER", "GET", "/declarations")).json().beyanlar;
    const onay = await call("P-LIDER", "POST", `/declarations/${kuyruk[0].id}/decision`, { karar: "ONAYLA" });
    expect(onay.statusCode, onay.body).toBe(200);
    expect((await pool.query(`SELECT durum FROM tasks WHERE id = $1`, [kart2])).rows[0].durum).toBe("TAMAMLANDI");
    expect(await durum()).toBe("TAMAMLANDI");
    expect((await pool.query(`SELECT kupa, kaynak FROM recognitions WHERE alan_id = $1`, [id.ayse])).rows).toEqual([
      { kupa: "ACIK_GOREV", kaynak: `bounty:${ilanId}` },
    ]);
    const kalemler = await payoutSources(db, "2099-12-31", id.ayse);
    expect(kalemler.filter((k) => k.kalem === "ACIK_GOREV")).toMatchObject([{ tur: "TAM_ZAMANLI", kaynak_id: ilanId, tutar: "2000.00", para_birimi: "TRY" }]);
    expect((await call("P-AYSE", "POST", `/bounties/${ilanId}/withdraw`)).json().hata).toBe("Teslimi onaylanan iş geri alınamaz");

    // Serbest uzman teslimi iş beyanıyla bildirir.
    const ilan2 = randomUUID();
    await call("P-LIDER", "POST", "/bounties", { id: ilan2, baslik: "İkon setini dışa aktar", story_point: 1, odul: 0, para_birimi: "USD" });
    expect((await call("P-JAN", "POST", `/bounties/${ilan2}/claim`)).statusCode).toBe(200);
    expect((await call("P-JAN", "POST", `/bounties/${ilan2}/deliver`)).json().hata).toBe(
      "Serbest uzman teslimi İş beyanım ekranından, fikri mülkiyet devri onayıyla bildirir",
    );
  });

  it("akşam raporunda tamamlandı seçilen Açık Görev kartı tamamlanmaz, teslim edilir", async () => {
    const ilanId = randomUUID();
    await call("P-LIDER", "POST", "/bounties", { id: ilanId, baslik: "Destek makrolarını gözden geçir", story_point: 2, odul: 50, para_birimi: "USD" });
    const kart = (await call("P-AYSE", "POST", `/bounties/${ilanId}/claim`)).json().task_id as string;
    const gun = businessDayOf(new Date(), "Europe/Istanbul");
    const plan = (await call("P-AYSE", "POST", `/me/day/${gun}/work/${kart}`)).json().isler as { task_id: string }[];
    const kapat = await call("P-AYSE", "POST", `/me/day/${gun}/close`, {
      durumlar: plan.map((i) => ({ task_id: i.task_id, durum: i.task_id === kart ? "TAMAMLANDI" : "DEVAM" })),
      basarilar: ["Destek makrolarının yarısını yeniden yazdım"],
    });
    expect(kapat.statusCode, kapat.body).toBe(200);
    expect((await pool.query(`SELECT durum FROM tasks WHERE id = $1`, [kart])).rows[0].durum).toBe("ACIK");
    expect((await call("P-AYSE", "GET", "/bounties?liste=BENIM")).json().ilanlar.find((b: { id: string }) => b.id === ilanId).durum).toBe(
      "TESLIM_BEKLIYOR",
    );
  });

  it("pod'u olmayan serbest uzmanın haftası gönderilmez: onaylayacak kimse yok", async () => {
    const t = await gorev("P-YALNIZ", "Kendi açtığım kart");
    expect((await beyan("P-YALNIZ", t, hafta.john)).statusCode).toBe(201);
    const g = await call("P-YALNIZ", "POST", "/me/declarations/submit", { hafta: hafta.john });
    expect(g.statusCode).toBe(409);
    expect(g.json().hata).toBe("Beyanını onaylayacak Pod Liderin yok; İK'dan seni bir pod'a (birime) bağlamasını iste");
    expect((await pool.query(`SELECT durum FROM work_declarations WHERE employee_id = $1`, [id.yalniz])).rows).toEqual([{ durum: "TASLAK" }]);
  });
});
