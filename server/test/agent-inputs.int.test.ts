/**
 * Ajanın çalışan girdileri: mola penceresi, zamanlayıcı, toplantı ve öneriler, görevler.
 * TEST_DATABASE_URL tanımlı değilse atlanır; veritabanı sıfırlanır.
 */
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { CompanyPool, createDb } from "../src/db/client.js";
import { migrate } from "../src/db/migrate.js";
import { businessDayOf } from "../src/compute/tz.js";
import { createTestAuth, registerDevice, type RegisteredDevice, type TestAuth } from "./helpers/auth.js";
import { openCollection } from "./helpers/toplama.js";

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)("ajan girdileri", () => {
  let pool: pg.Pool;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let auth: TestAuth;
  let ali: RegisteredDevice;
  let ayse: RegisteredDevice;
  const id = { ali: randomUUID(), ayse: randomUUID(), pasif: randomUUID(), mudur: randomUUID(), ekip: randomUUID(), baskaEkip: randomUUID() };

  const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString();
  const call = (d: RegisteredDevice, method: "GET" | "POST" | "PUT", path: string, payload?: object) =>
    app.inject({ method, url: `/api/v1${path}`, headers: d.headers, ...(payload ? { payload } : {}) });

  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: url });
    await admin.connect();
    await admin.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await admin.end();
    await migrate(url!, () => {});

    pool = new CompanyPool({ connectionString: url });
    await pool.query(`INSERT INTO offices (id, ad) VALUES (1, 'Merkez')`);
    await pool.query(
      `INSERT INTO employees (id, crm_personel_id, office_id, ad_soyad, eposta, aktif) VALUES
         ($1, 'CRM-1', 1, 'Ali Kaya', 'ali@sirket.test', true),
         ($2, 'CRM-2', 1, 'Ayşe Demir', 'ayse@sirket.test', true),
         ($3, 'CRM-3', 1, 'Eski Çalışan', NULL, false),
         ($4, 'CRM-M', 1, 'Mehmet Yılmaz', 'mehmet@sirket.test', true)`,
      [id.ali, id.ayse, id.pasif, id.mudur],
    );
    await pool.query(
      `INSERT INTO org_units (id, ad, tur, yonetici_id) VALUES ($1, 'Ekip A', 'EKIP', $3), ($2, 'Ekip B', 'EKIP', NULL)`,
      [id.ekip, id.baskaEkip, id.mudur],
    );
    await pool.query(`INSERT INTO unit_memberships (employee_id, unit_id, baslangic) VALUES ($1, $2, '2026-01-01')`, [id.ali, id.ekip]);

    auth = await createTestAuth();
    app = await buildApp(createDb(pool), { logger: false }, { userAuth: auth.userAuth, agentAuth: auth.agentAuth });
    await openCollection(pool);
    ali = await registerDevice(app, auth, "CRM-1");
    ayse = await registerDevice(app, auth, "CRM-2");
  });

  afterAll(async () => {
    await app?.close();
    await pool?.end();
  });

  describe("POST /agent/classify", () => {
    it("seçimi kaydeder, günü kuyruğa ekler, tekrar gönderimde çift kayıt açmaz", async () => {
      const payload = { event_uuid: randomUUID(), baslangic: minutesAgo(50), bitis: minutesAgo(20), secim: "TELEFON" };
      const first = await call(ali, "POST", "/agent/classify", payload);
      expect(first.json()).toEqual({ kaydedildi: true });
      expect((await call(ali, "POST", "/agent/classify", payload)).json()).toEqual({ kaydedildi: false });

      const { rows } = await pool.query(
        `SELECT kategori, alt_tur, kaynak, device_id FROM classifications WHERE employee_id = $1`,
        [id.ali],
      );
      expect(rows).toEqual([{ kategori: "DIGER", alt_tur: "TELEFON", kaynak: "MOLA_PENCERESI", device_id: ali.deviceId }]);
      const q = await pool.query(`SELECT count(*)::int AS n FROM recompute_queue WHERE employee_id = $1`, [id.ali]);
      expect(q.rows[0].n).toBeGreaterThan(0);
    });

    it("ters, gelecekteki ve 24 saatten uzun aralıkları reddeder", async () => {
      const bad = async (baslangic: string, bitis: string) =>
        (await call(ali, "POST", "/agent/classify", { event_uuid: randomUUID(), baslangic, bitis, secim: "MOLA" })).statusCode;
      expect(await bad(minutesAgo(10), minutesAgo(20))).toBe(400);
      expect(await bad(minutesAgo(10), minutesAgo(-60))).toBe(400);
      expect(await bad(minutesAgo(26 * 60), minutesAgo(10))).toBe(400);
    });

    it("48 saatten eski ve kapatılmış güne düşen aralık sınıflandırılmaz; kayıtlı seçimin tekrarı reddedilmez", async () => {
      const gonder = (payload: object) => call(ali, "POST", "/agent/classify", payload);
      const eski = await gonder({ event_uuid: randomUUID(), baslangic: minutesAgo(50 * 60), bitis: minutesAgo(49 * 60), secim: "MOLA" });
      expect(eski.statusCode).toBe(400);
      expect(eski.json().hata).toBe("Yalnızca son 48 saatteki aralıklar sınıflandırılabilir; daha eskisi için düzeltme talebi gerekir");
      expect((await gonder({ event_uuid: randomUUID(), baslangic: minutesAgo(47 * 60), bitis: minutesAgo(46 * 60), secim: "MOLA" })).json()).toEqual({
        kaydedildi: true,
      });

      const kayitli = { event_uuid: randomUUID(), baslangic: minutesAgo(15), bitis: minutesAgo(10), secim: "TELEFON" };
      expect((await gonder(kayitli)).json()).toEqual({ kaydedildi: true });
      const gun = businessDayOf(new Date(Date.now() - 9 * 60_000), "Europe/Istanbul");
      await pool.query(`INSERT INTO daily_plans (id, employee_id, is_gunu, onaylandi) VALUES ($1, $2, $3, true)`, [randomUUID(), id.ali, gun]);
      try {
        const kapali = await gonder({ event_uuid: randomUUID(), baslangic: minutesAgo(9), bitis: minutesAgo(8), secim: "MOLA" });
        expect(kapali.statusCode).toBe(409);
        expect(kapali.json().hata).toBe("Gün kapatıldı; değişiklik için düzeltme talebi gerekir");
        // Gün kapanmadan kaydedilmiş seçimin (ağ kesintisi sonrası) tekrarı hata vermez.
        expect((await gonder(kayitli)).json()).toEqual({ kaydedildi: false });
      } finally {
        await pool.query(`DELETE FROM daily_plans WHERE employee_id = $1 AND is_gunu = $2`, [id.ali, gun]);
      }
    });
  });

  describe("görevler ve zamanlayıcı", () => {
    let kendi: string;

    it("çalışan kendine görev açar; aynı kimlikle tekrar açılmaz", async () => {
      kendi = randomUUID();
      const first = await call(ali, "POST", "/agent/tasks", { id: kendi, baslik: "Teklif hazırlığı", is_turu: "SATIS" });
      expect(first.statusCode).toBe(201);
      expect(first.json()).toMatchObject({ id: kendi, baslik: "Teklif hazırlığı", atandi: false, atayan: null });
      expect((await call(ali, "POST", "/agent/tasks", { id: kendi, baslik: "Teklif hazırlığı" })).statusCode).toBe(200);
      // Aynı kimliği başkası kullanamaz.
      expect((await call(ayse, "POST", "/agent/tasks", { id: kendi, baslik: "x" })).statusCode).toBe(409);
    });

    it("proje yalnızca çalışanın ekibinin listesinden seçilebilir", async () => {
      const [own, other] = [randomUUID(), randomUUID()];
      await pool.query(`INSERT INTO projects (id, ad, unit_id) VALUES ($1, 'Portal', $3), ($2, 'Başka', $4)`, [own, other, id.ekip, id.baskaEkip]);
      expect((await call(ali, "POST", "/agent/tasks", { id: randomUUID(), baslik: "a", proje_id: own })).statusCode).toBe(201);
      expect((await call(ali, "POST", "/agent/tasks", { id: randomUUID(), baslik: "b", proje_id: other })).statusCode).toBe(400);
    });

    it("yöneticinin atadığı görev listenin başında ve atayanıyla gelir", async () => {
      const atanan = randomUUID();
      await pool.query(
        `INSERT INTO tasks (id, atanan_id, olusturan_id, baslik, olusturma_zamani) VALUES ($1, $2, $3, 'Müşteri sunumu', now() - interval '2 days')`,
        [atanan, id.ali, id.mudur],
      );
      const { gorevler } = (await call(ali, "GET", "/agent/tasks")).json();
      expect(gorevler[0]).toMatchObject({ id: atanan, atandi: true, atayan: { employee_id: id.mudur, ad_soyad: "Mehmet Yılmaz" } });
      expect(gorevler.map((g: { id: string }) => g.id)).toContain(kendi);
      expect((await call(ayse, "GET", "/agent/tasks")).json().gorevler).toEqual([]);
    });

    it("zamanlayıcı yalnızca kendi açık görevine kurulur; null durdurur", async () => {
      const set = (d: RegisteredDevice, task_id: string | null) =>
        call(d, "PUT", "/agent/timer", { event_uuid: randomUUID(), task_id, cihaz_zamani: new Date().toISOString() });
      expect((await set(ali, kendi)).json()).toEqual({ kaydedildi: true });
      expect((await set(ali, null)).json()).toEqual({ kaydedildi: true });
      expect((await set(ayse, kendi)).statusCode).toBe(400);
      await pool.query(`UPDATE tasks SET durum = 'TAMAMLANDI' WHERE id = $1`, [kendi]);
      expect((await set(ali, kendi)).statusCode).toBe(400);
      const { rows } = await pool.query(`SELECT task_id FROM timer_events WHERE employee_id = $1 ORDER BY id`, [id.ali]);
      expect(rows).toEqual([{ task_id: kendi }, { task_id: null }]);
    });
  });

  describe("toplantı ve katılımcı önerisi", () => {
    const toplanti = randomUUID();

    it("katılımcı seçimi için aktif çalışanlar listelenir (kendisi ve pasifler hariç)", async () => {
      const { kisiler } = (await call(ali, "GET", "/agent/people")).json();
      expect(kisiler.map((k: { ad_soyad: string }) => k.ad_soyad)).toEqual(["Ayşe Demir", "Mehmet Yılmaz"]);
    });

    it("başlatılan toplantı açık kalır; öneri yalnızca aktif katılımcılara gider", async () => {
      const res = await call(ali, "POST", "/agent/meeting", {
        islem: "BASLAT",
        toplanti_id: toplanti,
        zaman: minutesAgo(30),
        katilimcilar: [id.ayse, id.pasif, id.ali],
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ toplanti_id: toplanti, bitis: null, oneri_gonderilen: 1 });
      // Tekrar gönderim yeni öneri açmaz.
      const again = await call(ali, "POST", "/agent/meeting", { islem: "BASLAT", toplanti_id: toplanti, zaman: minutesAgo(30), katilimcilar: [id.ayse] });
      expect(again.json().oneri_gonderilen).toBe(0);
    });

    it("katılımcı öneriyi görür ve kabul edince toplantı onun kaydına da işlenir", async () => {
      const { oneriler } = (await call(ayse, "GET", "/agent/meeting/suggestions")).json();
      expect(oneriler).toHaveLength(1);
      expect(oneriler[0]).toMatchObject({ toplanti_id: toplanti, bitis: null, duzenleyen: { employee_id: id.ali, ad_soyad: "Ali Kaya" } });

      const karar = await call(ayse, "POST", `/agent/meeting/suggestions/${oneriler[0].oneri_id}`, { karar: "KABUL" });
      expect(karar.json()).toEqual({ kaydedildi: true });
      expect((await call(ayse, "POST", `/agent/meeting/suggestions/${oneriler[0].oneri_id}`, { karar: "RED" })).statusCode).toBe(404);
      expect((await call(ayse, "GET", "/agent/meeting/suggestions")).json().oneriler).toEqual([]);

      const { rows } = await pool.query(`SELECT kaynak_toplanti, olusturan, bitis FROM calendar_events WHERE employee_id = $1`, [id.ayse]);
      expect(rows).toEqual([{ kaynak_toplanti: toplanti, olusturan: id.ali, bitis: null }]);
    });

    it("düzenleyen bitirince kabul eden katılımcının kaydı da biter", async () => {
      const zaman = minutesAgo(5);
      const res = await call(ali, "POST", "/agent/meeting", { islem: "BITIR", toplanti_id: toplanti, zaman });
      expect(res.json()).toMatchObject({ bitis: zaman });
      const { rows } = await pool.query(`SELECT bitis FROM calendar_events WHERE employee_id = $1`, [id.ayse]);
      expect(rows[0].bitis.toISOString()).toBe(zaman);
      // Tekrar BITIR kaydı değiştirmez.
      expect((await call(ali, "POST", "/agent/meeting", { islem: "BITIR", toplanti_id: toplanti, zaman: minutesAgo(1) })).json().bitis).toBe(zaman);
    });

    it("bilinmeyen toplantı 404, başkasının toplantısını bitirmek 404 döner", async () => {
      expect((await call(ali, "POST", "/agent/meeting", { islem: "BITIR", toplanti_id: randomUUID(), zaman: minutesAgo(1) })).statusCode).toBe(404);
      const t = randomUUID();
      await call(ali, "POST", "/agent/meeting", { islem: "BASLAT", toplanti_id: t, zaman: minutesAgo(10) });
      expect((await call(ayse, "POST", "/agent/meeting", { islem: "BITIR", toplanti_id: t, zaman: minutesAgo(1) })).statusCode).toBe(404);
      await call(ali, "POST", "/agent/meeting", { islem: "BITIR", toplanti_id: t, zaman: minutesAgo(1) });
    });

    it("katılımcı düzenleyenin toplantı kimliğiyle hiçbir kaydı bitiremez; düzenleyen hepsini bitirir", async () => {
      const t = randomUUID();
      await call(ali, "POST", "/agent/meeting", { islem: "BASLAT", toplanti_id: t, zaman: minutesAgo(20), katilimcilar: [id.ayse] });
      const oneri = (await call(ayse, "GET", "/agent/meeting/suggestions")).json().oneriler.find((o: { toplanti_id: string }) => o.toplanti_id === t);
      await call(ayse, "POST", `/agent/meeting/suggestions/${oneri.oneri_id}`, { karar: "KABUL" });
      const bitisler = async () =>
        (await pool.query(`SELECT bitis FROM calendar_events WHERE id = $1 OR kaynak_toplanti = $1`, [t])).rows.map((r) => r.bitis);
      expect(await bitisler()).toEqual([null, null]);
      expect((await call(ayse, "POST", "/agent/meeting", { islem: "BITIR", toplanti_id: t, zaman: minutesAgo(5) })).statusCode).toBe(404);
      expect(await bitisler()).toEqual([null, null]);
      await call(ali, "POST", "/agent/meeting", { islem: "BITIR", toplanti_id: t, zaman: minutesAgo(1) });
      expect((await bitisler()).filter((b) => b === null)).toEqual([]);
    });

    it("bitirilmeyen toplantı 2 saat sonra bitmiş sayılır (canlı durum)", async () => {
      const presence = async () => {
        const token = await auth.userToken("CRM-2");
        const res = await app.inject({ method: "GET", url: "/api/v1/presence/live", headers: { authorization: `Bearer ${token}` } });
        return res.json().kisiler.find((k: { crm_personel_id: string }) => k.crm_personel_id === "CRM-2").durum;
      };
      const eski = randomUUID();
      await call(ayse, "POST", "/agent/meeting", { islem: "BASLAT", toplanti_id: eski, zaman: minutesAgo(150) });
      expect(await presence()).not.toBe("TOPLANTIDA");
      await call(ayse, "POST", "/agent/meeting", { islem: "BASLAT", toplanti_id: randomUUID(), zaman: minutesAgo(60) });
      expect(await presence()).toBe("TOPLANTIDA");
    });

    it("açık toplantım: bitirilmemiş toplantı ve katılımcı sayısı; bitirilen ya da 2 saati geçen gelmez", async () => {
      const acik = async (d: RegisteredDevice) => {
        const res = await call(d, "GET", "/agent/meeting");
        expect(res.statusCode).toBe(200);
        return res.json();
      };
      expect(await acik(ali)).toEqual({ toplanti: null });
      const t = randomUUID();
      const baslangic = minutesAgo(15);
      await call(ali, "POST", "/agent/meeting", { islem: "BASLAT", toplanti_id: t, zaman: baslangic, katilimcilar: [id.ayse, id.mudur, id.pasif] });
      expect(await acik(ali)).toEqual({ toplanti: { id: t, baslangic, katilimci_sayisi: 2 } });
      // Reddeden katılımcı sayılmaz.
      const oneri = (await call(ayse, "GET", "/agent/meeting/suggestions")).json().oneriler.find((o: { toplanti_id: string }) => o.toplanti_id === t);
      await call(ayse, "POST", `/agent/meeting/suggestions/${oneri.oneri_id}`, { karar: "RED" });
      expect((await acik(ali)).toplanti.katilimci_sayisi).toBe(1);
      await call(ali, "POST", "/agent/meeting", { islem: "BITIR", toplanti_id: t, zaman: minutesAgo(1) });
      expect(await acik(ali)).toEqual({ toplanti: null });
      await call(ali, "POST", "/agent/meeting", { islem: "BASLAT", toplanti_id: randomUUID(), zaman: minutesAgo(150) });
      expect(await acik(ali)).toEqual({ toplanti: null });
    });
  });

  describe("öğle arası kuralı", () => {
    it("öğle penceresindeki ilk uzun boşluk için mola penceresi istenmez, ikinci için istenir", async () => {
      // Öğle penceresi: 3 saat önce – 20 dk önce (İstanbul yerel saati). İş günü 05:00'te başlar ve öğle
      // penceresi iş gününün takvim tarihine göre kurulur; pencere 05:00'ı aşıyorsa ya da gece yarısından
      // sonra başlıyorsa (yerel 00:00–08:10 arası çalışma) senaryo önceki gün 23:00'te bitecek kadar geriye kayar.
      const yerel = (d: Date) =>
        new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Istanbul", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(d);
      const [sa, dk] = yerel(new Date()).split(":").map(Number) as [number, number];
      const kayma = sa * 60 + dk < 8 * 60 + 10 ? sa * 60 + dk + 60 : 0;
      const ago = (m: number) => minutesAgo(m + kayma);
      const hhmm = (m: number) => yerel(new Date(Date.now() - (m + kayma) * 60_000));
      await pool.query(`UPDATE offices SET ogle_baslangic = $1, ogle_bitis = $2 WHERE id = 1`, [hhmm(180), hhmm(20)]);
      await pool.query(`DELETE FROM classifications`);
      await pool.query(`DELETE FROM calendar_events WHERE employee_id = $1`, [id.ayse]);

      const hb = (from: number, to: number) =>
        Array.from({ length: Math.floor((from - to) / 5) }, (_, i) => ({ event_uuid: randomUUID(), tip: "HEARTBEAT", cihaz_zamani: ago(from - (i + 1) * 5) }));
      const send = (events: object[]) =>
        call(ayse, "POST", "/agent/events", { device_id: ayse.deviceId, gonderim_zamani: new Date().toISOString(), events });

      // Ajan gibi: dönüşten (UNLOCK) hemen sonra gönderir; dönüşteki aktiflik henüz çok kısa.
      const first = await send([
        { event_uuid: randomUUID(), tip: "UNLOCK", cihaz_zamani: ago(170) },
        ...hb(170, 140),
        { event_uuid: randomUUID(), tip: "LOCK", cihaz_zamani: ago(140) },
        { event_uuid: randomUUID(), tip: "UNLOCK", cihaz_zamani: ago(95) },
      ]);
      expect(first.json().siniflandir).toEqual([]);

      const second = await send([
        ...hb(95, 80),
        { event_uuid: randomUUID(), tip: "LOCK", cihaz_zamani: ago(80) },
        { event_uuid: randomUUID(), tip: "UNLOCK", cihaz_zamani: ago(40) },
      ]);
      expect(second.json().siniflandir).toHaveLength(1);
    });
  });
});
