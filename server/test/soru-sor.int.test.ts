/**
 * SynergyHub 3. aşama (0049_soru_sor.sql): Soru Sor. Adıyla ya da anonim soru; soran en aydınlatıcı yanıtı
 * seçer, yanıtlayana Bilgelik Kupası gider. Anonim soranın kimliği veritabanına, denetim kaydına ve istek
 * günlüğüne yazılmaz; soruyu yalnızca anahtar sahiplenir. Haftanın Merak Sorusunu İK yayımlar; hafta içinde
 * yanıtlayan Merak Puanı alır. İK gizler. TEST_DATABASE_URL tanımlı değilse atlanır; veritabanı sıfırlanır.
 */
import { createHash, randomUUID } from "node:crypto";
import { Writable } from "node:stream";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { CompanyPool, createDb } from "../src/db/client.js";
import { migrate } from "../src/db/migrate.js";
import { appRolePool } from "./helpers/app-role.js";
import { createTestAuth, type TestAuth } from "./helpers/auth.js";

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)("Soru Sor (SynergyHub 3. aşama)", () => {
  let pool: pg.Pool;
  let appPool: pg.Pool;
  let db: ReturnType<typeof createDb>;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let auth: TestAuth;
  /** Günlüğü yakalanan ikinci uygulama: anonim rotalarda istek satırı yazılmamalı. */
  let logged: Awaited<ReturnType<typeof buildApp>>;
  const gunluk: string[] = [];
  const id = { ayse: randomUUID(), john: randomUUID(), jan: randomUUID(), ik: randomUUID() };
  let buHafta = "";

  const istek = async (a: typeof app, kim: string, method: "GET" | "POST", path: string, payload?: unknown, roller: string[] = []) =>
    a.inject({
      method,
      url: `/api/v1${path}`,
      headers: { authorization: `Bearer ${await auth.userToken(kim, roller.length ? { roller } : {})}` },
      ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
    });
  const call = (kim: string, method: "GET" | "POST", path: string, payload?: unknown, roller: string[] = []) =>
    istek(app, kim, method, path, payload, roller);
  const ik = (method: "GET" | "POST", path: string, payload?: unknown) => call("P-IK", method, path, payload, ["IK"]);
  const sor = (kim: string, baslik: string, anonim = false) => call(kim, "POST", "/questions", { baslik, metin: "Ayrıntı", anonim });
  const yanitla = (kim: string, soru: string, metin = "Şöyle yapabilirsin: önce testi yaz") => call(kim, "POST", `/questions/${soru}/answers`, { metin });
  const sayi = async (tablo: string) => Number((await pool.query(`SELECT count(*) FROM ${tablo}`)).rows[0].count);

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
         ($4, 'P-IK', 'İK', 'ik@firma.test', 'Ankara', 'Europe/Istanbul', 'TAM_ZAMANLI', true, '2020-01-06')`,
      [id.ayse, id.john, id.jan, id.ik],
    );
    buHafta = (await pool.query(`SELECT date_trunc('week', now() AT TIME ZONE 'Europe/Istanbul')::date::text AS h`)).rows[0].h;
    auth = await createTestAuth();
    app = await buildApp(db, { logger: false }, { userAuth: auth.userAuth, agentAuth: auth.agentAuth });
    const stream = new Writable({
      write(chunk, _enc, cb) {
        gunluk.push(String(chunk));
        cb();
      },
    });
    logged = await buildApp(db, { logger: { level: "info", stream } }, { userAuth: auth.userAuth, agentAuth: auth.agentAuth });
  });

  afterAll(async () => {
    await app?.close();
    await logged?.close();
    await appPool?.end();
    await pool?.end();
  });

  it("adıyla soru: yanıt gelince sorana bildirim, soran yanıt seçince yanıtlayana Bilgelik Kupası", async () => {
    const s = await sor("P-AYSE", "Postgres'te RLS nasıl test edilir?");
    expect(s.statusCode, s.body).toBe(201);
    expect(s.json()).toMatchObject({ anahtar: null, soru: { anonim: false, soran: { employee_id: id.ayse, ad_soyad: "Ayşe" }, benim: true, yanit_sayisi: 0, cozuldu: false } });
    const soru = s.json().soru.id as string;

    const y = await yanitla("P-JAN", soru);
    expect(y.statusCode, y.body).toBe(201);
    expect(y.json()).toMatchObject({ yazan: { employee_id: id.jan, sehir: "Berlin" }, secildi: false, benim: true, merak_puani: null });
    const { rows: bildirim } = await pool.query(`SELECT tur, baslik, govde, baglanti FROM notifications WHERE alici_id = $1`, [id.ayse]);
    expect(bildirim).toEqual([
      { tur: "SORU", baslik: "Yeni yanıt: Postgres'te RLS nasıl test edilir?", govde: "Jan soruna yanıt yazdı", baglanti: { ekran: "soru-sor", soru_id: soru } },
    ]);
    // Kendi sorusunu yanıtlayana bildirim gitmez.
    const kendi = await yanitla("P-AYSE", soru, "Ek bilgi: Postgres 16 kullanıyoruz");
    expect((await pool.query(`SELECT count(*) FROM notifications WHERE alici_id = $1`, [id.ayse])).rows[0].count).toBe("1");

    // Başkası seçemez; soran kendi yanıtını seçemez.
    expect((await call("P-JOHN", "POST", `/questions/${soru}/accept`, { yanit_id: y.json().id })).json().hata).toBe("Yanıtı yalnızca soruyu soran seçer");
    expect((await call("P-AYSE", "POST", `/questions/${soru}/accept`, { yanit_id: kendi.json().id })).json().hata).toBe("Kendi yanıtını seçemezsin");
    expect((await call("P-AYSE", "POST", `/questions/${soru}/accept`, { yanit_id: randomUUID() })).statusCode).toBe(404);

    const sec = await call("P-AYSE", "POST", `/questions/${soru}/accept`, { yanit_id: y.json().id });
    expect(sec.statusCode, sec.body).toBe(200);
    expect(sec.json().soru.cozuldu).toBe(true);
    expect(sec.json().yanitlar.map((a: { secildi: boolean; yazan: { employee_id: string } }) => [a.yazan.employee_id, a.secildi])).toEqual([
      [id.jan, true],
      [id.ayse, false],
    ]);
    const { rows: kupa } = await pool.query(`SELECT alan_id, veren_id, kupa, puan, kaynak FROM recognitions`);
    expect(kupa).toEqual([{ alan_id: id.jan, veren_id: null, kupa: "BILGELIK", puan: 15, kaynak: `soru:${soru}` }]);
    expect((await pool.query(`SELECT baslik FROM notifications WHERE alici_id = $1`, [id.jan])).rows).toEqual([{ baslik: "Bilgelik Kupası (+15)" }]);
    expect((await call("P-AYSE", "POST", `/questions/${soru}/accept`, { yanit_id: y.json().id })).json().hata).toBe("Bu soruda yanıt zaten seçildi");
  });

  it("anonim soru: soran hiçbir yerde tutulmaz; anahtar sahibi yanıtları görür ve seçer", async () => {
    const denetim = await sayi("audit_log");
    const bildirim = await sayi("notifications");
    const s = await sor("P-JOHN", "Maaşımı nasıl pazarlık ederim?", true);
    expect(s.statusCode, s.body).toBe(201);
    const { soru, anahtar } = s.json() as { soru: { id: string; soran: unknown; anonim: boolean; benim: boolean }; anahtar: string };
    expect(soru).toMatchObject({ anonim: true, soran: null, benim: false });
    expect(anahtar).toMatch(/^[\w-]{43}$/);

    // Veritabanında soran yok; yalnızca anahtarın özeti var. Denetim kaydı ve bildirim yazılmaz.
    const { rows } = await pool.query(`SELECT soran_id, encode(anahtar_ozeti, 'hex') AS ozet FROM questions WHERE id = $1`, [soru.id]);
    expect(rows).toEqual([{ soran_id: null, ozet: createHash("sha256").update(anahtar).digest("hex") }]);
    const { rows: izler } = await pool.query(
      `SELECT table_name, column_name FROM information_schema.columns
       WHERE table_schema = 'public' AND data_type = 'uuid' AND column_name <> 'id'`,
    );
    for (const { table_name, column_name } of izler) {
      const { rows: r } = await pool.query(`SELECT count(*) FROM ${table_name} WHERE ${column_name} = $1`, [id.john]);
      if (table_name !== "employees") expect([table_name, column_name, r[0].count]).toEqual([table_name, column_name, "0"]);
    }
    expect(await sayi("audit_log")).toBe(denetim);
    expect(await sayi("notifications")).toBe(bildirim);

    // Başkaları soranı görmez; anahtar sahibi sorusunu bulur, yanlış anahtar boş döner.
    const akis = (await call("P-AYSE", "GET", "/questions")).json();
    expect(akis.sorular.find((q: { id: string }) => q.id === soru.id)).toMatchObject({ anonim: true, soran: null });
    const benim = await call("P-JOHN", "POST", "/questions/mine", { anahtarlar: [anahtar, "x".repeat(43)] });
    expect(benim.json().sorular.map((q: { id: string; anahtar: string }) => [q.id, q.anahtar])).toEqual([[soru.id, anahtar]]);
    expect((await call("P-AYSE", "POST", "/questions/mine", { anahtarlar: ["y".repeat(43)] })).json().sorular).toEqual([]);

    // Yanıt gelince anonim sorana bildirim gidemez; anahtarsız ya da yanlış anahtarla seçilmez.
    const y = await yanitla("P-JAN", soru.id, "Piyasa verisiyle git, rakam ilk sen söyle");
    expect(await sayi("notifications")).toBe(bildirim);
    expect((await call("P-JOHN", "POST", `/questions/${soru.id}/accept`, { yanit_id: y.json().id })).statusCode).toBe(403);
    expect((await call("P-JOHN", "POST", `/questions/${soru.id}/accept`, { yanit_id: y.json().id, anahtar: "z".repeat(43) })).statusCode).toBe(403);
    const sec = await call("P-JOHN", "POST", `/questions/${soru.id}/accept`, { yanit_id: y.json().id, anahtar });
    expect(sec.statusCode, sec.body).toBe(200);
    expect((await pool.query(`SELECT count(*) FROM recognitions WHERE alan_id = $1 AND kupa = 'BILGELIK'`, [id.jan])).rows[0].count).toBe("2");

    // Anahtar sahibi kendi (adıyla yazdığı) yanıtını seçemez.
    const s2 = (await sor("P-JOHN", "Berlin'de serbest çalışanın vergisi?", true)).json();
    const kendi = await yanitla("P-JOHN", s2.soru.id, "Kendime not: Steuerberater'a sor");
    expect((await call("P-JOHN", "POST", `/questions/${s2.soru.id}/accept`, { yanit_id: kendi.json().id, anahtar: s2.anahtar })).json().hata).toBe(
      "Kendi yanıtını seçemezsin",
    );
  });

  it("Soru Sor rotalarında istek günlüğü yazılmaz (IP ve adres yok); diğer rotalarda yazılır", async () => {
    gunluk.length = 0;
    const s = await istek(logged, "P-JOHN", "POST", "/questions", { baslik: "Hatayı kime bildirmeliyim?", anonim: true });
    expect(s.statusCode, s.body).toBe(201);
    const soru = s.json().soru.id as string;
    await istek(logged, "P-JOHN", "POST", "/questions/mine", { anahtarlar: [s.json().anahtar] });
    const y = await istek(logged, "P-JAN", "POST", `/questions/${soru}/answers`, { metin: "Sorun bildir düğmesiyle" });
    await istek(logged, "P-JOHN", "POST", `/questions/${soru}/accept`, { yanit_id: y.json().id, anahtar: s.json().anahtar });
    // Seçimden hemen sonra soruyu yeniden açmak da günlükte iz bırakmaz.
    await istek(logged, "P-JOHN", "GET", `/questions/${soru}`);
    await istek(logged, "P-JOHN", "GET", "/questions");
    const yazilan = gunluk.join("");
    expect(yazilan).not.toContain("/questions");
    expect(yazilan).not.toContain("remoteAddress");
    expect(yazilan).not.toContain(id.john);
    await istek(logged, "P-JOHN", "GET", "/recognitions/me");
    expect(gunluk.join("")).toContain("/api/v1/recognitions/me");
  });

  it("İK anonim sorduğunda kişisine zaman damgası yazılmaz (İK rolünün görülme anı soruyla eşleşmesin)", async () => {
    await pool.query(`UPDATE employees SET ik_rolu_goruldu = NULL WHERE id = $1`, [id.ik]);
    const s = await ik("POST", "/questions", { baslik: "Ekipler arası iletişimi nasıl iyileştiririz?", anonim: true });
    expect(s.statusCode, s.body).toBe(201);
    await ik("GET", "/questions");
    expect((await pool.query(`SELECT ik_rolu_goruldu FROM employees WHERE id = $1`, [id.ik])).rows[0].ik_rolu_goruldu).toBeNull();
    // Diğer rotalarda yazılır (İK bildirimlerinin alıcıları).
    await ik("GET", "/recognitions/me");
    expect((await pool.query(`SELECT ik_rolu_goruldu FROM employees WHERE id = $1`, [id.ik])).rows[0].ik_rolu_goruldu).not.toBeNull();
  });

  it("süzgeçler ve sayfalama: yanıtsızlar, adımla sorduklarım", async () => {
    const b = (await sor("P-JAN", "Boston'la toplantı saati ne zaman?")).json().soru.id;
    const yanitsiz = (await call("P-AYSE", "GET", "/questions?durum=yanitsiz")).json().sorular as { id: string; yanit_sayisi: number }[];
    expect(yanitsiz.map((q) => q.id)).toContain(b);
    expect(yanitsiz.every((q) => q.yanit_sayisi === 0)).toBe(true);
    const benim = (await call("P-JAN", "GET", "/questions?durum=benim")).json().sorular;
    expect(benim.map((q: { baslik: string; benim: boolean }) => [q.baslik, q.benim])).toEqual([["Boston'la toplantı saati ne zaman?", true]]);
    const s1 = (await call("P-AYSE", "GET", "/questions?limit=2")).json();
    expect(s1.sorular).toHaveLength(2);
    const s2 = (await call("P-AYSE", "GET", `/questions?limit=2&once=${s1.devam}`)).json();
    expect(s2.sorular.map((q: { id: string }) => q.id)).not.toContain(s1.sorular[0].id);
  });

  it("Haftanın Merak Sorusu: İK yayımlar, gelecek haftanınkini yalnızca İK görür, hafta içinde yanıtlayan bir kez Merak Puanı alır", async () => {
    const gelecek = new Date(`${buHafta}T00:00:00Z`);
    gelecek.setUTCDate(gelecek.getUTCDate() + 7);
    const gecen = new Date(`${buHafta}T00:00:00Z`);
    gecen.setUTCDate(gecen.getUTCDate() - 7);
    const sali = new Date(`${buHafta}T00:00:00Z`);
    sali.setUTCDate(sali.getUTCDate() + 1);
    const tarih = (d: Date) => d.toISOString().slice(0, 10);
    const merak = { baslik: "Şehrinde en sevdiğin çalışma köşesi neresi?", metin: "Bir fotoğraf da ekleyebilirsin" };

    expect((await call("P-AYSE", "POST", "/questions/merak", { ...merak, hafta: buHafta })).statusCode).toBe(403);
    expect((await ik("POST", "/questions/merak", { ...merak, hafta: tarih(sali) })).json().hata).toBe("Hafta bir pazartesi olmalı");
    expect((await ik("POST", "/questions/merak", { ...merak, hafta: tarih(gecen) })).json().hata).toBe("Geçmiş bir haftaya Merak sorusu yayımlanmaz");
    const m = await ik("POST", "/questions/merak", { ...merak, hafta: buHafta });
    expect(m.statusCode, m.body).toBe(201);
    expect(m.json()).toMatchObject({ tur: "MERAK", hafta: buHafta, soran: { employee_id: id.ik } });
    expect((await ik("POST", "/questions/merak", { ...merak, hafta: buHafta })).statusCode).toBe(409);
    const sonraki = await ik("POST", "/questions/merak", { baslik: "Bu yıl öğrendiğin en ilginç şey?", hafta: tarih(gelecek) });
    expect(sonraki.statusCode).toBe(201);

    expect((await call("P-JOHN", "GET", "/questions?tur=MERAK")).json().sorular.map((q: { hafta: string }) => q.hafta)).toEqual([buHafta]);
    expect((await ik("GET", "/questions?tur=MERAK")).json().sorular).toHaveLength(2);
    expect((await call("P-JOHN", "GET", `/questions/${sonraki.json().id}`)).statusCode).toBe(404);
    // Merak soruları ana akışta yok.
    expect((await call("P-JOHN", "GET", "/questions")).json().sorular.some((q: { tur: string }) => q.tur === "MERAK")).toBe(false);

    const once = (await call("P-JOHN", "GET", "/questions/merak")).json();
    expect(once).toMatchObject({ hafta: buHafta, soru: { id: m.json().id }, katildin: false, puan: 10 });
    const y1 = await yanitla("P-JOHN", m.json().id, "Charles nehri kıyısında bir kafe");
    expect(y1.json().merak_puani).toBe(10);
    expect((await yanitla("P-JOHN", m.json().id, "Bir de kütüphane")).json().merak_puani).toBeNull();
    expect((await call("P-JOHN", "GET", "/questions/merak")).json().katildin).toBe(true);
    // Yayımlayan İK puan almaz; Merak sorusunda yanıt seçilmez; gelecek haftanınkine yanıt verilemez.
    expect((await ik("POST", `/questions/${m.json().id}/answers`, { metin: "Ofisteki balkon" })).json().merak_puani).toBeNull();
    expect((await ik("POST", `/questions/${m.json().id}/accept`, { yanit_id: y1.json().id })).json().hata).toBe("Merak sorusunda yanıt seçilmez");
    expect((await yanitla("P-JAN", sonraki.json().id)).statusCode).toBe(404);
    const { rows } = await pool.query(`SELECT alan_id, puan, kaynak FROM recognitions WHERE kupa = 'MERAK'`);
    expect(rows).toEqual([{ alan_id: id.john, puan: 10, kaynak: `merak:${m.json().id}` }]);
  });

  it("İK soruyu ve yanıtı gerekçesiyle gizler: başkaları görmez, yazan ve İK görür, gizli soru yanıtlanmaz", async () => {
    const s = (await sor("P-AYSE", "Uygunsuz bir soru örneği")).json().soru.id;
    const y = (await yanitla("P-JAN", s, "Uygunsuz bir yanıt örneği")).json().id;
    expect((await call("P-AYSE", "POST", `/questions/${s}/hide`, { gerekce: "Kurallara aykırı içerik" })).statusCode).toBe(403);
    expect((await ik("POST", `/questions/answers/${y}/hide`, { gerekce: "Kişisel saldırı içeriyor" })).statusCode).toBe(200);
    expect((await call("P-JOHN", "GET", `/questions/${s}`)).json().yanitlar).toEqual([]);
    expect((await call("P-JAN", "GET", `/questions/${s}`)).json().yanitlar[0].gizlendi.gerekce).toBe("Kişisel saldırı içeriyor");
    expect((await ik("POST", `/questions/answers/${y}/hide`, { gerekce: "Kişisel saldırı içeriyor" })).statusCode).toBe(409);

    const h = await ik("POST", `/questions/${s}/hide`, { gerekce: "Kurallara aykırı içerik" });
    expect(h.statusCode, h.body).toBe(200);
    expect(h.json().soru.gizlendi.gerekce).toBe("Kurallara aykırı içerik");
    expect((await call("P-JOHN", "GET", `/questions/${s}`)).statusCode).toBe(404);
    expect((await call("P-JOHN", "GET", "/questions")).json().sorular.some((q: { id: string }) => q.id === s)).toBe(false);
    expect((await call("P-AYSE", "GET", `/questions/${s}`)).json().soru.gizlendi).not.toBeNull();
    // Başkası gizli soruyu hiç görmez (404); soran görür ama yanıtlayamaz.
    expect((await yanitla("P-JOHN", s)).statusCode).toBe(404);
    expect((await yanitla("P-AYSE", s)).json().hata).toBe("Bu soru gizlendi; yanıtlanamaz");
    const { rows } = await pool.query(`SELECT yapan, islem FROM audit_log WHERE islem IN ('SORU_GIZLE', 'YANIT_GIZLE') ORDER BY zaman`);
    expect(rows).toEqual([
      { yapan: id.ik, islem: "YANIT_GIZLE" },
      { yapan: id.ik, islem: "SORU_GIZLE" },
    ]);
  });

  it("gizlenen Merak sorusu haftasını tutmaz: İK yerine yenisini yayımlar", async () => {
    const h = new Date(`${buHafta}T00:00:00Z`);
    h.setUTCDate(h.getUTCDate() + 21);
    const hafta = h.toISOString().slice(0, 10);
    const ilk = await ik("POST", "/questions/merak", { baslik: "Yazım hatalı bir Merak sorusu", hafta });
    expect(ilk.statusCode, ilk.body).toBe(201);
    expect((await ik("POST", "/questions/merak", { baslik: "Düzeltilmiş Merak sorusu", hafta })).statusCode).toBe(409);
    expect((await ik("POST", `/questions/${ilk.json().id}/hide`, { gerekce: "Yazım hatası; yenisi yayımlanacak" })).statusCode).toBe(200);
    const yeni = await ik("POST", "/questions/merak", { baslik: "Düzeltilmiş Merak sorusu", hafta });
    expect(yeni.statusCode, yeni.body).toBe(201);
  });

  it("seçilen yanıtın yazarı imha edilse de soruda ikinci kez yanıt seçilmez (ikinci Bilgelik Kupası yok)", async () => {
    const s = (await sor("P-AYSE", "Yeni başlayana hangi kitabı önerirsin?")).json().soru.id as string;
    const y1 = (await yanitla("P-JAN", s, "Temiz Kod")).json().id as string;
    const y2 = (await yanitla("P-JOHN", s, "Pragmatik Programcı")).json().id as string;
    expect((await call("P-AYSE", "POST", `/questions/${s}/accept`, { yanit_id: y1 })).statusCode).toBe(200);
    // İmha yanıtı siler; seçim (ON DELETE SET NULL) boşalır.
    await pool.query(`DELETE FROM recognitions WHERE kaynak = $1`, [`soru:${s}`]);
    await pool.query(`DELETE FROM question_answers WHERE id = $1`, [y1]);
    expect((await pool.query(`SELECT secilen_yanit_id FROM questions WHERE id = $1`, [s])).rows[0].secilen_yanit_id).toBeNull();
    expect((await call("P-AYSE", "POST", `/questions/${s}/accept`, { yanit_id: y2 })).json().hata).toBe("Bu soruda yanıt zaten seçildi");
    expect((await pool.query(`SELECT count(*) FROM recognitions WHERE kaynak = $1`, [`soru:${s}`])).rows[0].count).toBe("0");
  });
});
