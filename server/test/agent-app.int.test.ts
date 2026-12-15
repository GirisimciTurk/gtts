/**
 * Ajan uygulaması: geçmiş (aylık) ve planlı toplantılar.
 * TEST_DATABASE_URL tanımlı değilse atlanır; veritabanı sıfırlanır.
 */
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { CompanyPool, createDb } from "../src/db/client.js";
import { migrate } from "../src/db/migrate.js";
import { addDays, businessDayOf, zonedToUtc } from "../src/compute/tz.js";
import { createTestAuth, registerDevice, type RegisteredDevice } from "./helpers/auth.js";
import { openCollection } from "./helpers/toplama.js";

const url = process.env.TEST_DATABASE_URL;
const TZ = "Europe/Istanbul";

describe.skipIf(!url)("ajan uygulaması", () => {
  let pool: pg.Pool;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let ali: RegisteredDevice;
  let ayse: RegisteredDevice;
  let mehmet: RegisteredDevice;
  const id = { ali: randomUUID(), ayse: randomUUID(), mehmet: randomUUID() };
  const device = randomUUID();
  const bugun = businessDayOf(new Date(), TZ);

  const call = (d: RegisteredDevice, method: "GET" | "POST", path: string, payload?: object) =>
    app.inject({ method, url: `/api/v1${path}`, headers: d.headers, ...(payload ? { payload } : {}) });
  const at = (tarih: string, hhmm: string) => zonedToUtc(tarih, hhmm, TZ);
  const olay = (tip: string, zaman: Date) =>
    pool.query(`INSERT INTO agent_events (event_uuid, employee_id, device_id, tip, cihaz_zamani, office_id) VALUES ($1, $2, $3, $4, $5, 1)`, [
      randomUUID(),
      id.ali,
      device,
      tip,
      zaman,
    ]);
  async function gun(tarih: string, gelis: string, cikis: string) {
    await olay("UNLOCK", at(tarih, gelis));
    for (let t = at(tarih, gelis).getTime() + 5 * 60_000; t < at(tarih, cikis).getTime(); t += 5 * 60_000) await olay("HEARTBEAT", new Date(t));
    await olay("LOCK", at(tarih, cikis));
  }

  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: url });
    await admin.connect();
    await admin.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await admin.end();
    await migrate(url!, () => {});
    pool = new CompanyPool({ connectionString: url });
    await pool.query(`INSERT INTO offices (id, ad) VALUES (1, 'Merkez')`);
    await pool.query(
      `INSERT INTO employees (id, crm_personel_id, office_id, mesai_baslangic, mesai_bitis, ad_soyad) VALUES
         ($1, 'CRM-1', 1, '09:00', '18:00', 'Ali Kaya'), ($2, 'CRM-2', 1, '09:00', '18:00', 'Ayşe Demir'),
         ($3, 'CRM-3', 1, '09:00', '18:00', 'Mehmet Yılmaz')`,
      [id.ali, id.ayse, id.mehmet],
    );
    // Kasım 2026: 2'si (Pzt) 25 dk geç gelip 30 dk erken çıktı, 3'ü zamanında, diğer iş günleri gelmedi.
    await gun("2026-11-02", "09:25", "17:30");
    await gun("2026-11-03", "08:55", "18:05");
    const auth = await createTestAuth();
    app = await buildApp(createDb(pool), { logger: false }, { userAuth: auth.userAuth, agentAuth: auth.agentAuth });
    await openCollection(pool);
    ali = await registerDevice(app, auth, "CRM-1");
    ayse = await registerDevice(app, auth, "CRM-2");
    mehmet = await registerDevice(app, auth, "CRM-3");
  });

  afterAll(async () => {
    await app?.close();
    await pool?.end();
  });

  describe("geçmiş", () => {
    it("ayın günleri: geç gelme, erken çıkma, devamsızlık ve ay toplamı", async () => {
      const res = await call(ali, "GET", "/agent/history?ay=2026-11");
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.gunler).toHaveLength(30);
      const g = (t: string) => body.gunler.find((x: { tarih: string }) => x.tarih === t);
      expect(g("2026-11-01")).toMatchObject({ gun_durumu: "HAFTA_TATILI", beklenen_baslangic: null, devamsiz: false });
      expect(g("2026-11-02")).toMatchObject({ gec_dk: 25, erken_dk: 30, devamsiz: false, beklenen_baslangic: at("2026-11-02", "09:00").toISOString() });
      expect(g("2026-11-02").gelis).toBe(at("2026-11-02", "09:25").toISOString());
      expect(g("2026-11-03")).toMatchObject({ gec_dk: null, erken_dk: null, devamsiz: false });
      expect(g("2026-11-04")).toMatchObject({ gelis: null, devamsiz: true });
      // Kasım 2026'da 21 iş günü.
      expect(body.toplam).toMatchObject({ is_gunu: 21, gelinen_gun: 2, gec_gun: 1, toplam_gec_dk: 25, erken_gun: 1, devamsiz_gun: 19, izinli_gun: 0 });
      expect(body.toplam.net_calisma_sn).toBeGreaterThan(14 * 3600);
    });

    it("bu ay bugüne kadar gelir; gelecek ay ve bozuk ay reddedilir", async () => {
      const ay = bugun.slice(0, 7);
      const res = await call(ali, "GET", `/agent/history?ay=${ay}`);
      expect(res.statusCode).toBe(200);
      expect(res.json().gunler.at(-1).tarih).toBe(bugun);
      const sonraki = addDays(`${ay}-28`, 7).slice(0, 7);
      expect((await call(ali, "GET", `/agent/history?ay=${sonraki}`)).statusCode).toBe(400);
      expect((await call(ali, "GET", "/agent/history?ay=2026-13")).statusCode).toBe(400);
    });
  });

  describe("planlı toplantılar", () => {
    const yarin = addDays(bugun, 1);
    let toplantiId = "";
    const takvim = async (kim: string) =>
      (await pool.query(`SELECT 1 FROM calendar_events WHERE employee_id = $1 AND kaynak = 'plan' AND harici_id = $2`, [kim, toplantiId])).rowCount;
    const bildirimler = async (kim: string) =>
      (await pool.query(`SELECT baslik, govde FROM notifications WHERE alici_id = $1 AND tur = 'TOPLANTI' ORDER BY sira`, [kim])).rows;

    it("düzenleyen planlar: katılımcılara davet gider, düzenleyenin takvimine yazılır", async () => {
      const res = await call(ali, "POST", "/agent/meetings", {
        baslik: "Sprint planlama",
        baslangic: at(yarin, "14:00").toISOString(),
        bitis: at(yarin, "15:00").toISOString(),
        katilimcilar: [id.ayse, id.mehmet, id.ali],
      });
      expect(res.statusCode).toBe(201);
      const m = res.json();
      toplantiId = m.id;
      expect(m).toMatchObject({ baslik: "Sprint planlama", ben_duzenleyen: true, yanitim: "KATILIYOR", iptal: false });
      expect(m.duzenleyen.ad_soyad).toBe("Ali Kaya");
      expect(m.katilimcilar.map((k: { ad_soyad: string; yanit: string }) => [k.ad_soyad, k.yanit])).toEqual([
        ["Ayşe Demir", "BEKLIYOR"],
        ["Mehmet Yılmaz", "BEKLIYOR"],
      ]);
      expect(await takvim(id.ali)).toBe(1);
      expect(await takvim(id.ayse)).toBe(0);
      const davet = await bildirimler(id.ayse);
      expect(davet).toHaveLength(1);
      expect(davet[0].baslik).toBe("Toplantı daveti: Ali Kaya");
      expect(davet[0].govde).toMatch(/14:00–15:00 · Sprint planlama$/);
    });

    it("katılımcı listede görür ve yanıtlar; kabul takvime yazar, ret siler, düzenleyene bildirim gider", async () => {
      const liste = (await call(ayse, "GET", "/agent/meetings")).json().toplantilar;
      expect(liste).toHaveLength(1);
      expect(liste[0]).toMatchObject({ id: toplantiId, ben_duzenleyen: false, yanitim: "BEKLIYOR" });

      const kabul = await call(ayse, "POST", `/agent/meetings/${toplantiId}/answer`, { yanit: "KATILIYOR" });
      expect(kabul.statusCode).toBe(200);
      expect(kabul.json().yanitim).toBe("KATILIYOR");
      expect(await takvim(id.ayse)).toBe(1);
      expect((await call(mehmet, "POST", `/agent/meetings/${toplantiId}/answer`, { yanit: "KATILMIYOR" })).statusCode).toBe(200);
      expect(await takvim(id.mehmet)).toBe(0);
      expect((await bildirimler(id.ali)).map((b) => b.baslik)).toEqual(["Ayşe Demir toplantıya katılıyor", "Mehmet Yılmaz toplantıya katılmıyor"]);

      // Davet edilmeyen göremez ve yanıtlayamaz.
      const yabanci = await call(ali, "POST", `/agent/meetings/${randomUUID()}/answer`, { yanit: "KATILIYOR" });
      expect(yabanci.statusCode).toBe(404);
    });

    it("yalnızca düzenleyen iptal eder; katılacaklara bildirim gider, takvimden silinir", async () => {
      expect((await call(mehmet, "POST", `/agent/meetings/${toplantiId}/cancel`)).statusCode).toBe(404);
      const res = await call(ali, "POST", `/agent/meetings/${toplantiId}/cancel`);
      expect(res.statusCode).toBe(200);
      expect(res.json().iptal).toBe(true);
      expect(await takvim(id.ali)).toBe(0);
      expect(await takvim(id.ayse)).toBe(0);
      expect((await bildirimler(id.ayse)).map((b) => b.baslik)).toEqual(["Toplantı daveti: Ali Kaya", "Toplantı iptal edildi: Ali Kaya"]);
      expect((await bildirimler(id.mehmet)).map((b) => b.baslik)).toEqual(["Toplantı daveti: Ali Kaya"]);
      expect((await call(ayse, "POST", `/agent/meetings/${toplantiId}/answer`, { yanit: "KATILIYOR" })).statusCode).toBe(409);
      expect((await call(ali, "POST", `/agent/meetings/${toplantiId}/cancel`)).statusCode).toBe(409);
    });

    it("geçersiz toplantılar reddedilir", async () => {
      const post = (b: object) => call(ali, "POST", "/agent/meetings", b);
      const saat = (h: string, t = yarin) => at(t, h).toISOString();
      expect((await post({ baslangic: saat("10:00", addDays(bugun, -2)), bitis: saat("11:00", addDays(bugun, -2)), katilimcilar: [id.ayse] })).statusCode).toBe(400);
      expect((await post({ baslangic: saat("10:00"), bitis: saat("19:00"), katilimcilar: [id.ayse] })).statusCode).toBe(400);
      expect((await post({ baslangic: saat("11:00"), bitis: saat("10:00"), katilimcilar: [id.ayse] })).statusCode).toBe(400);
      expect((await post({ baslangic: saat("10:00"), bitis: saat("11:00"), katilimcilar: [id.ali] })).statusCode).toBe(400);
      expect((await post({ baslangic: saat("10:00"), bitis: saat("11:00"), katilimcilar: [randomUUID()] })).statusCode).toBe(400);
      expect((await post({ baslangic: saat("10:00", addDays(bugun, 120)), bitis: saat("11:00", addDays(bugun, 120)), katilimcilar: [id.ayse] })).statusCode).toBe(400);
    });

    it("kabul edilen toplantı hesaplamada TOPLANTI sayılır", async () => {
      const now = Date.now();
      await olay("UNLOCK", new Date(now - 10 * 60_000));
      const res = await call(ali, "POST", "/agent/meetings", {
        baslangic: new Date(now - 2 * 60_000).toISOString(),
        bitis: new Date(now + 30 * 60_000).toISOString(),
        katilimcilar: [id.ayse],
      });
      expect(res.statusCode).toBe(201);
      expect(res.json().baslik).toBeNull();
      const ozet = (await call(ali, "GET", "/agent/day/bugun/summary")).json().ozet;
      expect(ozet.toplanti_sn).toBeGreaterThan(60);
      // Başlamış toplantı iptal edilmez, yanıtı değişmez.
      expect((await call(ali, "POST", `/agent/meetings/${res.json().id}/cancel`)).statusCode).toBe(409);
      expect((await call(ayse, "POST", `/agent/meetings/${res.json().id}/answer`, { yanit: "KATILIYOR" })).statusCode).toBe(409);
    });
  });
  describe("mesai düzeltmesi", () => {
    const gecmis = async () => (await call(ali, "GET", "/agent/history?ay=2026-11")).json();
    const gunu = (body: { gunler: { tarih: string }[] }, t: string) => body.gunler.find((g) => g.tarih === t) as Record<string, unknown>;
    // Yönetici onayı (CRM'deki karar ucunun yazdığı alanlar).
    const onayla = (cid: string) =>
      pool.query(`UPDATE corrections SET durum = 'ONAYLANDI', karar_zamani = now(), onaylayan = $2 WHERE id = $1`, [cid, id.ayse]);

    it("geç gelinen günün gelişi düzeltilir: talep bekler, onaylanınca gecikme kalkar", async () => {
      const res = await call(ali, "POST", "/agent/corrections", {
        tarih: "2026-11-02",
        gelis: at("2026-11-02", "09:00").toISOString(),
        gerekce: "Kapıda kart okuyucu arızalıydı",
      });
      expect(res.statusCode).toBe(201);
      expect(res.json()).toMatchObject({ tur: "MESAI", durum: "BEKLIYOR", eski_deger: { gelis: at("2026-11-02", "09:25").toISOString() } });
      const tekrar = await call(ali, "POST", "/agent/corrections", { tarih: "2026-11-02", cikis: at("2026-11-02", "18:00").toISOString(), gerekce: "x" });
      expect(tekrar.statusCode).toBe(409);

      let g = gunu(await gecmis(), "2026-11-02");
      expect(g.gec_dk).toBe(25);
      expect(g.duzeltme).toMatchObject({ durum: "BEKLIYOR", gelis: at("2026-11-02", "09:00").toISOString(), cikis: null });

      await onayla(res.json().id);
      g = gunu(await gecmis(), "2026-11-02");
      expect(g.gec_dk).toBeNull();
      expect(g.gelis).toBe(at("2026-11-02", "09:00").toISOString());
      expect((g.duzeltme as { durum: string }).durum).toBe("ONAYLANDI");
    });

    it("gelinmemiş gün için geliş ve çıkış verilir; onaylanınca devamsızlık kalkar", async () => {
      const res = await call(ali, "POST", "/agent/corrections", {
        tarih: "2026-11-04",
        gelis: at("2026-11-04", "09:00").toISOString(),
        cikis: at("2026-11-04", "18:00").toISOString(),
        gerekce: "Bilgisayarım serviste, ofisteydim",
      });
      expect(res.statusCode).toBe(201);
      await onayla(res.json().id);
      const g = gunu(await gecmis(), "2026-11-04");
      expect(g).toMatchObject({ devamsiz: false, gec_dk: null, gelis: at("2026-11-04", "09:00").toISOString() });
    });

    it("geçersiz talepler reddedilir", async () => {
      const post = (b: object) => call(ali, "POST", "/agent/corrections", { gerekce: "x", ...b });
      const yarin = addDays(bugun, 1);
      expect((await post({ tarih: yarin, gelis: at(yarin, "09:00").toISOString() })).statusCode).toBe(400);
      expect((await post({ tarih: "2026-11-05", gelis: at("2026-11-06", "09:00").toISOString() })).statusCode).toBe(400);
      expect((await post({ tarih: "2026-11-05", gelis: at("2026-11-05", "18:00").toISOString(), cikis: at("2026-11-05", "09:00").toISOString() })).statusCode).toBe(400);
      expect((await post({ tarih: "2026-11-05" })).statusCode).toBe(400);
      expect((await post({ tarih: "2026-11-05", gelis: at("2026-11-05", "09:00").toISOString(), gerekce: " " })).statusCode).toBe(400);
    });
  });
  describe("ayarlar", () => {
    it("kayıt yoksa ülkeden varsayılan; CRM bilgisi değişmez", async () => {
      const res = await call(mehmet, "GET", "/agent/preferences");
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({
        tercihler: { dil: "tr", bolge: "tr-TR", saat_sistemi: 24, para_birimi: "TRY", hafta_baslangici: 1 },
        kayitli: false,
        crm: {
          ulke: "TR",
          saat_dilimi: "Europe/Istanbul",
          ofis: "Merkez",
          mesai: { baslangic: "09:00", bitis: "18:00", gunler: [1, 2, 3, 4, 5], esnek: false, mola_dk: null },
        },
      });
    });

    it("kaydedilir; bozuk değer reddedilir", async () => {
      const yeni = { dil: "en", bolge: "en-US", saat_sistemi: 12, para_birimi: "USD", hafta_baslangici: 0 };
      const put = await app.inject({ method: "PUT", url: "/api/v1/agent/preferences", headers: mehmet.headers, payload: yeni });
      expect(put.statusCode).toBe(200);
      expect(put.json()).toMatchObject({ tercihler: yeni, kayitli: true });
      expect((await call(mehmet, "GET", "/agent/preferences")).json().tercihler).toEqual(yeni);
      // Başkasının tercihi etkilenmez.
      expect((await call(ali, "GET", "/agent/preferences")).json().kayitli).toBe(false);
      for (const bozuk of [{ ...yeni, bolge: "xx-YY" }, { ...yeni, saat_sistemi: 13 }, { ...yeni, dil: "de" }]) {
        expect((await app.inject({ method: "PUT", url: "/api/v1/agent/preferences", headers: mehmet.headers, payload: bozuk })).statusCode).toBe(400);
      }
    });

    it("toplantı bildirimi alıcının dilinde ve saat biçiminde yazılır", async () => {
      const yarin = addDays(bugun, 1);
      const res = await call(ali, "POST", "/agent/meetings", {
        baslik: "Demo",
        baslangic: at(yarin, "14:00").toISOString(),
        bitis: at(yarin, "15:00").toISOString(),
        katilimcilar: [id.mehmet, id.ayse],
      });
      expect(res.statusCode).toBe(201);
      const son = async (kim: string) =>
        (await pool.query(`SELECT baslik, govde FROM notifications WHERE alici_id = $1 ORDER BY sira DESC LIMIT 1`, [kim])).rows[0];
      const en = await son(id.mehmet);
      expect(en.baslik).toBe("Meeting invitation: Ali Kaya");
      expect(en.govde).toMatch(/0?2:00\sPM.0?3:00\sPM · Demo$/);
      const tr = await son(id.ayse);
      expect(tr.baslik).toBe("Toplantı daveti: Ali Kaya");
      expect(tr.govde).toMatch(/14:00–15:00 · Demo$/);
    });

    it("hata metinleri çalışanın dilinde döner", async () => {
      // Mehmet İngilizce seçti (önceki test), Ayşe'nin kaydı yok (TR varsayılanı).
      const gecmis = { baslangic: at(addDays(bugun, -2), "10:00").toISOString(), bitis: at(addDays(bugun, -2), "11:00").toISOString() };
      const en = await call(mehmet, "POST", "/agent/meetings", { ...gecmis, katilimcilar: [id.ayse] });
      expect(en.statusCode).toBe(400);
      expect(en.json().hata).toBe("A meeting cannot be planned in the past");
      const tr = await call(ayse, "POST", "/agent/meetings", { ...gecmis, katilimcilar: [id.mehmet] });
      expect(tr.json().hata).toBe("Geçmiş bir saate toplantı planlanamaz");
      // Değişkenli metin de çevrilir.
      const uzak = addDays(bugun, 120);
      const ileri = await call(mehmet, "POST", "/agent/meetings", { baslangic: at(uzak, "10:00").toISOString(), bitis: at(uzak, "11:00").toISOString(), katilimcilar: [id.ayse] });
      expect(ileri.json().hata).toMatch(/^A meeting can be planned at most \d+ days ahead$/);
      // Gövde doğrulaması kimlik doğrulamadan önce olur; o an çalışan bilinmez, Accept-Language geçerlidir.
      const bozuk = await app.inject({ method: "POST", url: "/api/v1/agent/meetings", headers: { ...mehmet.headers, "accept-language": "en" }, payload: { baslangic: "dün" } });
      expect(bozuk.json()).toMatchObject({ hata: "Invalid request", ayrinti: expect.any(Array) });
      // Kimliksiz istekte Accept-Language.
      const kimliksiz = await app.inject({ method: "GET", url: "/api/v1/agent/preferences", headers: { "accept-language": "en-US,en;q=0.9" } });
      expect(kimliksiz.statusCode).toBe(401);
      expect(kimliksiz.json().hata).toMatch(/required/);
    });
  });
});
