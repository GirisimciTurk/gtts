/**
 * Sabah planı, akşam raporu, günü kapatma ve saha bildirimi.
 * TEST_DATABASE_URL tanımlı değilse atlanır; veritabanı sıfırlanır.
 */
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { createDb } from "../src/db/client.js";
import { migrate } from "../src/db/migrate.js";
import { addDays, businessDayOf, isoWeekday, zonedToUtc } from "../src/compute/tz.js";
import { createTestAuth, registerDevice, type RegisteredDevice } from "./helpers/auth.js";

const url = process.env.TEST_DATABASE_URL;
const TZ = "Europe/Istanbul";
/**
 * Rapor testleri saatten bağımsız olsun diye geçmiş bir iş günü: dünden önceki son hafta içi günü. Günü
 * kapatma ve saha gerçekleşen saatleri son 7 günle sınırlı olduğundan sabit bir tarih kullanılmaz.
 */
const GECMIS = (() => {
  let d = addDays(businessDayOf(new Date(), TZ), -2);
  while (isoWeekday(d) > 5) d = addDays(d, -1);
  return d;
})();
const at = (hhmm: string, date = GECMIS) => zonedToUtc(date, hhmm, TZ).toISOString();

describe.skipIf(!url)("plan, rapor ve saha", () => {
  let pool: pg.Pool;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let ali: RegisteredDevice;
  let ayse: RegisteredDevice;
  let auth: Awaited<ReturnType<typeof createTestAuth>>;
  const id = { ali: randomUUID(), ayse: randomUUID(), mudur: randomUUID() };
  const task = { kendi: randomUUID(), atanan: randomUUID(), dunden: randomUUID(), baska: randomUUID() };
  const bugun = businessDayOf(new Date(), TZ);

  const call = (d: RegisteredDevice, method: "GET" | "POST" | "PUT", path: string, payload?: object) =>
    app.inject({ method, url: `/api/v1${path}`, headers: d.headers, ...(payload ? { payload } : {}) });

  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: url });
    await admin.connect();
    await admin.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await admin.end();
    await migrate(url!, () => {});
    pool = new pg.Pool({ connectionString: url });
    await pool.query(`INSERT INTO offices (id, ad) VALUES (1, 'Merkez')`);
    await pool.query(
      `INSERT INTO employees (id, crm_personel_id, office_id, mesai_baslangic, mesai_bitis, ad_soyad) VALUES
         ($1, 'CRM-1', 1, '09:00', '18:00', 'Ali Kaya'), ($2, 'CRM-2', 1, '09:00', '18:00', 'Ayşe Demir'),
         ($3, 'CRM-M', 1, '09:00', '18:00', 'Mehmet Yılmaz')`,
      [id.ali, id.ayse, id.mudur],
    );
    await pool.query(
      `INSERT INTO tasks (id, atanan_id, olusturan_id, baslik, olusturma_zamani) VALUES
         ($1, $5, $5, 'Kendi görevim', now() - interval '3 days'),
         ($2, $5, $6, 'Yöneticinin atadığı', now() - interval '1 hour'),
         ($3, $5, $5, 'Dünden kalan', now() - interval '5 days'),
         ($4, $7, $7, 'Ayşenin görevi', now())`,
      [task.kendi, task.atanan, task.dunden, task.baska, id.ali, id.mudur, id.ayse],
    );
    auth = await createTestAuth();
    app = await buildApp(createDb(pool), { logger: false }, { userAuth: auth.userAuth, agentAuth: auth.agentAuth });
    ali = await registerDevice(app, auth, "CRM-1");
    ayse = await registerDevice(app, auth, "CRM-2");
  });

  afterAll(async () => {
    await app?.close();
    await pool?.end();
  });

  describe("sabah planı", () => {
    it("yöneticinin yeni atadığı görev en üstte; dünün notu ve yarım kalanlar gelir", async () => {
      const dun = addDays(bugun, -1);
      const { rows } = await pool.query(
        `INSERT INTO daily_plans (id, employee_id, is_gunu, yarin_notu, onaylandi) VALUES ($1, $2, $3, 'Teklifi bitir', false) RETURNING id`,
        [randomUUID(), id.ali, dun],
      );
      await pool.query(`INSERT INTO daily_plan_items (plan_id, task_id, planli, durum) VALUES ($1, $2, true, 'DEVAM')`, [rows[0].id, task.dunden]);
      await pool.query(`INSERT INTO daily_summaries (employee_id, is_gunu, gelis, gun_durumu) VALUES ($1, $2, now() - interval '1 day', 'NORMAL')`, [id.ali, dun]);

      const res = await call(ali, "GET", `/agent/day/${bugun}/plan`);
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.plan).toBeNull();
      expect(body.aday_gorevler.map((t: { id: string }) => t.id)).toEqual([task.atanan, task.dunden, task.kendi]);
      expect(body.aday_gorevler[1]).toMatchObject({ dunden_kalan: true });
      expect(body).toMatchObject({ dunku_not: "Teklifi bitir", kapanmamis_rapor: dun, gun_kapali: false });
      expect(body.plan_yok).toBe(Date.now() >= zonedToUtc(bugun, "11:00", TZ).getTime());
    });

    it("plan yalnızca bugün ve kendi açık görevleriyle girilir; yeniden seçilebilir", async () => {
      const put = (tarih: string, gorevler: string[]) => call(ali, "PUT", `/agent/day/${tarih}/plan`, { gorevler, not_metni: "Sabah notu" });
      expect((await put(addDays(bugun, -1), [task.kendi])).statusCode).toBe(400);
      expect((await put(bugun, [task.baska])).statusCode).toBe(400);
      expect((await put(bugun, [])).statusCode).toBe(400);
      expect((await put(bugun, Array.from({ length: 101 }, () => randomUUID()))).statusCode).toBe(400);

      expect((await put(bugun, [task.kendi, task.atanan])).json().plan.gorevler.sort()).toEqual([task.kendi, task.atanan].sort());
      const again = (await put(bugun, [task.dunden])).json();
      expect(again.plan).toMatchObject({ gorevler: [task.dunden], not_metni: "Sabah notu" });
      expect(again.plan_yok).toBe(false);
    });

    it("gelecek gün sorgulanamaz", async () => {
      expect((await call(ali, "GET", `/agent/day/${addDays(bugun, 1)}/plan`)).statusCode).toBe(400);
    });

    it("tepsi paneli özeti: kendi günü, plan girildi mi, gün kapandı mı", async () => {
      const a = await call(ali, "GET", "/agent/day/bugun/summary");
      expect(a.statusCode).toBe(200);
      expect(a.json()).toMatchObject({ ozet: { tarih: bugun, gelis: null }, plan_girildi: true, gun_kapandi: false });
      expect((await call(ayse, "GET", "/agent/day/bugun/summary")).json()).toMatchObject({ plan_girildi: false, gun_kapandi: false });
      expect((await call(ali, "GET", `/agent/day/${addDays(bugun, 1)}/summary`)).statusCode).toBe(400);
      expect(a.json().mola_hakki_sn).toBeNull();
      await pool.query(`UPDATE employees SET gunluk_mola_dk = 45 WHERE id = $1`, [id.ali]);
      expect((await call(ali, "GET", "/agent/day/bugun/summary")).json().mola_hakki_sn).toBe(45 * 60);
      await pool.query(`UPDATE employees SET gunluk_mola_dk = NULL WHERE id = $1`, [id.ali]);
    });
  });

  describe("günlük işlerim", () => {
    type Is = { task_id: string; tamamlandi: boolean; tamamlanma_zamani: string | null };
    let token: string;
    const panel = (method: "GET" | "PUT", path: string, payload?: object) =>
      app.inject({ method, url: `/api/v1${path}`, headers: { authorization: `Bearer ${token}` }, ...(payload ? { payload } : {}) });
    const durum = async (taskId: string) => (await pool.query(`SELECT durum FROM tasks WHERE id = $1`, [taskId])).rows[0].durum;
    const bul = (body: { isler: Is[] }, taskId: string) => body.isler.find((i) => i.task_id === taskId)!;

    beforeAll(async () => {
      token = await auth.userToken("CRM-1");
    });
    afterAll(async () => {
      // Sonraki testler görevleri açık bekler.
      await pool.query(`UPDATE tasks SET durum = 'ACIK' WHERE id = ANY($1::uuid[])`, [[task.kendi, task.atanan, task.dunden]]);
      await call(ali, "PUT", `/agent/day/${bugun}/plan`, { gorevler: [task.dunden], not_metni: "Sabah notu" });
    });

    it("plan maddeleri sırayla gelir; masaüstünden tiklenir, panelden geri alınır", async () => {
      expect((await call(ali, "PUT", `/agent/day/${bugun}/plan`, { gorevler: [task.kendi, task.atanan] })).statusCode).toBe(200);
      const liste = await call(ali, "GET", "/agent/day/bugun/work");
      expect(liste.statusCode).toBe(200);
      expect(liste.json()).toMatchObject({ tarih: bugun, plan_girildi: true, gun_kapali: false });
      // Yöneticinin atadığı önce.
      expect(liste.json().isler.map((i: Is) => i.task_id)).toEqual([task.atanan, task.kendi]);
      expect(liste.json().isler[0]).toMatchObject({
        baslik: "Yöneticinin atadığı",
        atandi: true,
        atayan: { employee_id: id.mudur, ad_soyad: "Mehmet Yılmaz" },
        tamamlandi: false,
        tamamlanma_zamani: null,
      });

      const tik = await call(ali, "PUT", `/agent/day/bugun/work/${task.kendi}`, { tamamlandi: true });
      expect(tik.statusCode).toBe(200);
      expect(bul(tik.json(), task.kendi).tamamlandi).toBe(true);
      expect(bul(tik.json(), task.kendi).tamamlanma_zamani).not.toBeNull();
      expect(await durum(task.kendi)).toBe("TAMAMLANDI");

      // Panel aynı listeyi görür ve işareti kaldırabilir.
      const p = await panel("GET", "/me/day/bugun/work");
      expect(p.statusCode).toBe(200);
      expect(p.json()).toEqual(tik.json());
      const geri = await panel("PUT", `/me/day/${bugun}/work/${task.kendi}`, { tamamlandi: false });
      expect(geri.statusCode).toBe(200);
      expect(bul(geri.json(), task.kendi)).toMatchObject({ tamamlandi: false, tamamlanma_zamani: null });
      expect(await durum(task.kendi)).toBe("ACIK");
    });

    it("plan yeniden kaydedilince işaret korunur; plan penceresinde yapıldı olarak görünür", async () => {
      await call(ali, "PUT", `/agent/day/bugun/work/${task.kendi}`, { tamamlandi: true });
      const plan = (await call(ali, "GET", "/agent/day/bugun/plan")).json();
      expect(plan.aday_gorevler.find((g: { id: string }) => g.id === task.kendi)).toMatchObject({ bugun_tamamlandi: true });
      expect(plan.aday_gorevler.find((g: { id: string }) => g.id === task.atanan)).toMatchObject({ bugun_tamamlandi: false });

      const kayit = await call(ali, "PUT", `/agent/day/${bugun}/plan`, { gorevler: [task.kendi, task.atanan, task.dunden] });
      expect(kayit.statusCode).toBe(200);
      const liste = (await call(ali, "GET", "/agent/day/bugun/work")).json();
      expect(liste.isler).toHaveLength(3);
      expect(bul(liste, task.kendi).tamamlandi).toBe(true);
    });

    it("iş sayısında sınır yok: 8 maddelik plan kaydedilir, hepsi listede", async () => {
      const ekler = Array.from({ length: 5 }, () => randomUUID());
      for (const [n, t] of ekler.entries()) {
        await pool.query(`INSERT INTO tasks (id, atanan_id, olusturan_id, baslik) VALUES ($1, $2, $2, $3)`, [t, id.ali, `Ek iş ${n + 1}`]);
      }
      try {
        const gorevler = [task.kendi, task.atanan, task.dunden, ...ekler];
        expect((await call(ali, "PUT", `/agent/day/${bugun}/plan`, { gorevler })).statusCode).toBe(200);
        const liste = (await call(ali, "GET", "/agent/day/bugun/work")).json();
        expect(liste.isler).toHaveLength(8);
        expect(bul(liste, task.kendi).tamamlandi).toBe(true);
      } finally {
        await call(ali, "PUT", `/agent/day/${bugun}/plan`, { gorevler: [task.kendi, task.atanan, task.dunden] });
        await pool.query(`UPDATE tasks SET durum = 'TAMAMLANDI' WHERE id = ANY($1::uuid[])`, [ekler]);
      }
    });

    it("planda olmayan, başkasının, geçmiş ya da kapanmış günün işi işaretlenmez", async () => {
      const put = (d: RegisteredDevice, tarih: string, taskId: string) => call(d, "PUT", `/agent/day/${tarih}/work/${taskId}`, { tamamlandi: true });
      expect((await put(ali, "bugun", task.baska)).statusCode).toBe(404);
      expect((await put(ayse, "bugun", task.kendi)).statusCode).toBe(404);
      expect((await put(ali, addDays(bugun, -1), task.atanan)).statusCode).toBe(400);
      expect((await call(ali, "GET", `/agent/day/${addDays(bugun, 1)}/work`)).statusCode).toBe(400);
      expect((await call(ayse, "GET", "/agent/day/bugun/work")).json()).toMatchObject({ plan_girildi: false, isler: [] });

      await pool.query(`UPDATE daily_plans SET onaylandi = true WHERE employee_id = $1 AND is_gunu = $2`, [id.ali, bugun]);
      try {
        expect((await put(ali, "bugun", task.atanan)).statusCode).toBe(409);
        expect((await call(ali, "GET", "/agent/day/bugun/work")).json().gun_kapali).toBe(true);
      } finally {
        await pool.query(`UPDATE daily_plans SET onaylandi = false WHERE employee_id = $1 AND is_gunu = $2`, [id.ali, bugun]);
      }
      expect(await durum(task.atanan)).toBe("ACIK");
    });
  });

  describe("akşam raporu ve günü kapatma", () => {
    beforeAll(async () => {
      // 25 Kasım: 09:00–13:00 aktif; 09:30–10:30 kendi görevine zamanlayıcı; 13:00–14:00 boşta (öğle penceresi yok → açıklanmamış);
      // 14:00–17:00 aktif; 15:00–16:00 toplantı.
      const hb = (from: string, to: string) => {
        const out = [];
        for (let t = Date.parse(at(from)) + 300_000; t < Date.parse(at(to)); t += 300_000) {
          out.push({ event_uuid: randomUUID(), tip: "HEARTBEAT", cihaz_zamani: new Date(t).toISOString() });
        }
        return out;
      };
      const ev = (tip: string, hhmm: string) => ({ event_uuid: randomUUID(), tip, cihaz_zamani: at(hhmm) });
      const res = await call(ali, "POST", "/agent/events", {
        device_id: ali.deviceId,
        gonderim_zamani: new Date().toISOString(),
        events: [ev("UNLOCK", "09:00"), ...hb("09:00", "13:00"), ev("LOCK", "13:00"), ev("UNLOCK", "14:00"), ...hb("14:00", "17:00"), ev("LOCK", "17:00")],
      });
      expect(res.statusCode).toBe(202);
      for (const [hhmm, task_id] of [["09:30", task.kendi], ["10:30", null]] as const) {
        await call(ali, "PUT", "/agent/timer", { event_uuid: randomUUID(), task_id, cihaz_zamani: at(hhmm) });
      }
      await pool.query(
        `INSERT INTO calendar_events (id, employee_id, harici_id, kaynak, baslangic, bitis) VALUES ($1, $2, 't1', 'ajan', $3, $4)`,
        [randomUUID(), id.ali, at("15:00"), at("16:00")],
      );
      const { rows } = await pool.query(
        `INSERT INTO daily_plans (id, employee_id, is_gunu, plan_zamani) VALUES ($1, $2, $3, $4) RETURNING id`,
        [randomUUID(), id.ali, GECMIS, at("09:05")],
      );
      await pool.query(`INSERT INTO daily_plan_items (plan_id, task_id, planli) VALUES ($1, $2, true), ($1, $3, true)`, [rows[0].id, task.kendi, task.atanan]);
    });

    it("rapor ön doldurulmuş gelir: planlı görev süreleri, toplantılar, görevsiz ve açıklanmamış süre", async () => {
      const r = (await call(ali, "GET", `/agent/day/${GECMIS}/report`)).json();
      expect(r.gun_kapali).toBe(false);
      expect(r.planli).toEqual([
        expect.objectContaining({ task_id: task.kendi, baslik: "Kendi görevim", sure_sn: 3600, durum: null }),
        expect.objectContaining({ task_id: task.atanan, sure_sn: 0 }),
      ]);
      expect(r.plan_disi).toEqual([]);
      expect(r.toplanti_sn).toBe(3600);
      expect(r.aciklanmamis).toEqual([{ baslangic: at("13:00"), bitis: at("14:00") }]);
      expect(r.aciklanmamis_sn).toBe(3600);
      expect(r.gorevsiz_sn).toBe(8 * 3600 - 3 * 3600); // 09–17 = 8 sa; −1 görev −1 toplantı −1 açıklanmamış
    });

    it("eksik durum, nedensiz bloke ve gün dışı dağıtım reddedilir", async () => {
      const close = (body: object) => call(ali, "POST", `/agent/day/${GECMIS}/close`, body);
      expect((await close({ durumlar: [{ task_id: task.kendi, durum: "TAMAMLANDI" }] })).statusCode).toBe(400);
      expect(
        (await close({ durumlar: [{ task_id: task.kendi, durum: "TAMAMLANDI" }, { task_id: task.atanan, durum: "BLOKE" }] })).statusCode,
      ).toBe(400);
      expect(
        (
          await close({
            durumlar: [{ task_id: task.kendi, durum: "TAMAMLANDI" }, { task_id: task.atanan, durum: "DEVAM" }],
            dagitimlar: [{ baslangic: at("10:00", addDays(GECMIS, -1)), bitis: at("11:00", addDays(GECMIS, -1)), task_id: task.dunden }],
          })
        ).statusCode,
      ).toBe(400);
      expect(
        (
          await close({
            durumlar: [{ task_id: task.kendi, durum: "TAMAMLANDI" }, { task_id: task.atanan, durum: "DEVAM" }],
            dagitimlar: [{ baslangic: at("11:00"), bitis: at("12:00"), task_id: task.baska }],
          })
        ).statusCode,
      ).toBe(400);
    });

    it("onay günü kapatır: durumlar, dağıtım ve sınıflandırma yazılır; ikinci onay 409", async () => {
      const res = await call(ali, "POST", `/agent/day/${GECMIS}/close`, {
        durumlar: [
          { task_id: task.kendi, durum: "TAMAMLANDI" },
          { task_id: task.atanan, durum: "BLOKE", bloke_nedeni: "Müşteri dönüş yapmadı" },
        ],
        dagitimlar: [{ baslangic: at("11:00"), bitis: at("12:00"), task_id: task.dunden }],
        siniflandirmalar: [{ baslangic: at("13:00"), bitis: at("14:00"), secim: "MOLA" }],
        yarin_notu: "Müşteriyi ara",
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().tarih).toBe(GECMIS);

      const { rows: items } = await pool.query(
        `SELECT task_id, planli, durum, bloke_nedeni FROM daily_plan_items i JOIN daily_plans p ON p.id = i.plan_id
         WHERE p.employee_id = $1 AND p.is_gunu = $2 ORDER BY planli DESC, durum`,
        [id.ali, GECMIS],
      );
      expect(items).toEqual([
        { task_id: task.atanan, planli: true, durum: "BLOKE", bloke_nedeni: "Müşteri dönüş yapmadı" },
        { task_id: task.kendi, planli: true, durum: "TAMAMLANDI", bloke_nedeni: null },
        { task_id: task.dunden, planli: false, durum: null, bloke_nedeni: null },
      ]);
      const { rows: t } = await pool.query(`SELECT durum FROM tasks WHERE id = $1`, [task.kendi]);
      expect(t[0].durum).toBe("TAMAMLANDI");

      // Dağıtım ve sınıflandırma hesaba yansır.
      const r = (await call(ali, "GET", `/agent/day/${GECMIS}/report`)).json();
      expect(r.gun_kapali).toBe(true);
      expect(r.plan_disi).toEqual([{ task_id: task.dunden, baslik: "Dünden kalan", sure_sn: 3600 }]);
      expect(r.aciklanmamis_sn).toBe(0);
      expect(r.yarin_notu).toBe("Müşteriyi ara");

      const again = await call(ali, "POST", `/agent/day/${GECMIS}/close`, { durumlar: [] });
      expect(again.statusCode).toBe(409);
    });
  });

  describe("saha bildirimi", () => {
    const yarin = addDays(bugun, 1);
    const gelecek = { id: randomUUID(), baslangic: zonedToUtc(yarin, "09:00", TZ).toISOString(), bitis: zonedToUtc(yarin, "17:00", TZ).toISOString() };

    it("önceden bildirim beklemede açılır; aynı kimlikle tekrar açılmaz; çakışan bildirim reddedilir", async () => {
      const first = await call(ayse, "POST", "/agent/field-days", { islem: "BILDIR", ...gelecek, crm_musteri_id: "M-42", not_metni: "Kurulum" });
      expect(first.statusCode).toBe(201);
      expect(first.json()).toMatchObject({ durum: "BEKLIYOR", sonradan: false, gerceklesen: null, crm_musteri_id: "M-42" });
      expect((await call(ayse, "POST", "/agent/field-days", { islem: "BILDIR", ...gelecek })).statusCode).toBe(200);
      const overlap = await call(ayse, "POST", "/agent/field-days", { islem: "BILDIR", ...gelecek, id: randomUUID() });
      expect(overlap.statusCode).toBe(409);
    });

    it("geçmiş saha günü yalnızca gerekçeyle açılır ve 'sonradan' işaretlenir", async () => {
      const past = { islem: "BILDIR", id: randomUUID(), baslangic: at("09:00"), bitis: at("12:00") };
      expect((await call(ayse, "POST", "/agent/field-days", past)).statusCode).toBe(400);
      const ok = await call(ayse, "POST", "/agent/field-days", { ...past, not_metni: "Acil arıza çağrısı" });
      expect(ok.json()).toMatchObject({ sonradan: true, durum: "BEKLIYOR" });
    });

    it("gerçekleşen saatler girilir; bilinmeyen ya da başkasının bildirimi 404", async () => {
      const past = { id: randomUUID(), baslangic: at("13:00"), bitis: at("17:00") };
      await call(ayse, "POST", "/agent/field-days", { islem: "BILDIR", ...past, not_metni: "Ziyaret" });
      await pool.query(`UPDATE field_days SET durum = 'ONAYLANDI' WHERE id = $1`, [past.id]);
      const res = await call(ayse, "POST", "/agent/field-days", { islem: "GERCEKLESEN", id: past.id, baslangic: at("13:30"), bitis: at("16:45") });
      expect(res.json()).toMatchObject({ durum: "ONAYLANDI", gerceklesen: { baslangic: at("13:30"), bitis: at("16:45") } });
      expect((await call(ali, "POST", "/agent/field-days", { islem: "GERCEKLESEN", id: past.id, baslangic: at("13:30"), bitis: at("16:45") })).statusCode).toBe(404);

      const list = (await call(ayse, "GET", "/agent/field-days")).json().saha_gunleri;
      expect(list.map((f: { id: string }) => f.id)).toContain(past.id);
      expect((await call(ali, "GET", "/agent/field-days")).json().saha_gunleri).toEqual([]);
    });

    describe("gerçekleşen saatlerin sınırları", () => {
      const gun = addDays(GECMIS, -1);
      const saat = (hhmm: string, date = gun) => at(hhmm, date);
      const saha = { id: randomUUID(), baslangic: saat("10:00"), bitis: saat("14:00") };
      const gir = (baslangic: string, bitis: string, fieldId = saha.id) =>
        call(ayse, "POST", "/agent/field-days", { islem: "GERCEKLESEN", id: fieldId, baslangic, bitis });
      const kayit = async () =>
        (await pool.query(`SELECT durum, onaylayan, karar_zamani FROM field_days WHERE id = $1`, [saha.id])).rows[0];
      const denetim = async () =>
        (
          await pool.query(`SELECT yapan, ayrinti FROM audit_log WHERE islem = 'SAHA_GERCEKLESEN' AND hedef = $1 ORDER BY id`, [
            `field_day:${saha.id}`,
          ])
        ).rows;

      beforeAll(async () => {
        expect((await call(ayse, "POST", "/agent/field-days", { islem: "BILDIR", ...saha, not_metni: "Müşteri kurulumu" })).statusCode).toBe(201);
        await pool.query(`UPDATE field_days SET durum = 'ONAYLANDI', onaylayan = $2, karar_zamani = now() WHERE id = $1`, [saha.id, id.mudur]);
      });

      it("başka iş gününe ya da planlanandan 3 saatten fazla sapan aralığa taşınamaz", async () => {
        const baskaGun = await gir(saat("10:00", GECMIS), saat("14:00", GECMIS));
        expect(baskaGun.statusCode).toBe(400);
        expect(baskaGun.json().hata).toBe("Gerçekleşen saatler planlanan saha günüyle aynı iş gününde olmalı");
        // Ertesi güne taşan bitiş de aynı gün sayılmaz (gün 05:00'te biter).
        expect((await gir(saat("16:00"), saat("05:30", GECMIS))).statusCode).toBe(400);
        const erken = await gir(saat("06:30"), saat("14:00"));
        expect(erken.statusCode).toBe(400);
        expect(erken.json().hata).toBe("Gerçekleşen saatler planlanandan en fazla 3 saat önce başlayıp 3 saat sonra bitebilir");
        expect((await gir(saat("10:00"), saat("17:30"))).statusCode).toBe(400);
        expect(await denetim()).toEqual([]);
        expect(await kayit()).toMatchObject({ durum: "ONAYLANDI", onaylayan: id.mudur });
      });

      it("onaylı bildirimde 60 dakikaya kadar taşma onayı korur; değişiklik denetime ve kuyruğa yazılır", async () => {
        await pool.query(`DELETE FROM recompute_queue WHERE employee_id = $1`, [id.ayse]);
        const res = await gir(saat("09:30"), saat("14:20")); // 30 + 20 dk taşma
        expect(res.statusCode).toBe(200);
        expect(res.json()).toMatchObject({ durum: "ONAYLANDI", gerceklesen: { baslangic: saat("09:30"), bitis: saat("14:20") } });
        expect(await kayit()).toMatchObject({ durum: "ONAYLANDI", onaylayan: id.mudur });
        expect(await denetim()).toEqual([
          {
            yapan: id.ayse,
            ayrinti: { onceki: null, yeni: { baslangic: saat("09:30"), bitis: saat("14:20") }, durum: "ONAYLANDI" },
          },
        ]);
        const { rows } = await pool.query(`SELECT to_char(is_gunu, 'YYYY-MM-DD') AS gun FROM recompute_queue WHERE employee_id = $1`, [id.ayse]);
        expect(rows.map((r: { gun: string }) => r.gun)).toContain(gun);
        // Aynı saatlerin tekrar gönderimi yeni denetim kaydı açmaz.
        expect((await gir(saat("09:30"), saat("14:20"))).statusCode).toBe(200);
        expect(await denetim()).toHaveLength(1);
      });

      it("60 dakikadan fazla taşma bildirimi yeniden onaya düşürür", async () => {
        const res = await gir(saat("08:00"), saat("15:30")); // 120 + 90 dk taşma
        expect(res.statusCode).toBe(200);
        expect(res.json()).toMatchObject({ durum: "BEKLIYOR", gerceklesen: { baslangic: saat("08:00"), bitis: saat("15:30") } });
        expect(await kayit()).toEqual({ durum: "BEKLIYOR", onaylayan: null, karar_zamani: null });
        expect((await denetim()).at(-1)!.ayrinti).toEqual({
          onceki: { baslangic: saat("09:30"), bitis: saat("14:20") },
          yeni: { baslangic: saat("08:00"), bitis: saat("15:30") },
          durum: "BEKLIYOR",
          onceki_durum: "ONAYLANDI",
          tasma_dk: 210,
        });
        // Beklemedeki bildirimde saatler yine sınırlar içinde değiştirilebilir.
        expect((await gir(saat("09:00"), saat("15:00"))).json()).toMatchObject({ durum: "BEKLIYOR" });
      });

      it("saha gününden 7 gün sonra gerçekleşen saat girilemez", async () => {
        const eski = addDays(businessDayOf(new Date(), TZ), -8);
        const f = { id: randomUUID(), baslangic: at("10:00", eski), bitis: at("12:00", eski) };
        expect((await call(ayse, "POST", "/agent/field-days", { islem: "BILDIR", ...f, not_metni: "Geç bildirim" })).statusCode).toBe(201);
        const res = await gir(f.baslangic, f.bitis, f.id);
        expect(res.statusCode).toBe(409);
        expect(res.json().hata).toBe("Gerçekleşen saatler saha gününden sonra en fazla 7 gün içinde girilebilir");
      });
    });
  });
});
