/**
 * Sistem sağlığı: ofis alarmı, depo doluluk uyarısı, GET /admin/health. TEST_DATABASE_URL yoksa atlanır.
 */
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { createDb, type Db } from "../src/db/client.js";
import { migrate } from "../src/db/migrate.js";
import { runHealthChecks, ScannerWatch } from "../src/jobs/system-health.js";
import { readiness } from "../src/jobs/readiness.js";
import type { MailMessage, Mailer } from "../src/jobs/email-digest.js";
import { createTestAuth, type TestAuth } from "./helpers/auth.js";

const url = process.env.TEST_DATABASE_URL;

/** 2 Aralık 2026 Çarşamba, İstanbul saatiyle (UTC+3). */
const at = (hhmm: string) => new Date(`2026-12-02T${hhmm}:00+03:00`);

class FakeMailer implements Mailer {
  sent: MailMessage[] = [];
  async send(m: MailMessage) {
    this.sent.push(m);
  }
}

describe.skipIf(!url)("sistem sağlığı", () => {
  let pool: pg.Pool;
  let db: Db;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let auth: TestAuth;
  let mailer: FakeMailer;
  const ali = randomUUID();
  const ayse = randomUUID();
  const boston = randomUUID();
  const can = randomUUID();
  const admin = randomUUID();
  const device = randomUUID();
  const opts = () => ({ quotaBytes: 1000, mailer, recipients: ["bt@sirket.com"] });

  const event = (employeeId: string, tip: string, zaman: Date) =>
    pool.query(
      `INSERT INTO agent_events (event_uuid, employee_id, device_id, tip, cihaz_zamani, sunucu_zamani) VALUES ($1, $2, $3, $4, $5, $5)`,
      [randomUUID(), employeeId, device, tip, zaman],
    );
  const openAlarms = async () =>
    (await pool.query<{ tur: string; hedef: string }>(`SELECT tur, hedef FROM system_alarms WHERE bitis IS NULL ORDER BY tur, hedef`)).rows;

  beforeAll(async () => {
    const c = new pg.Client({ connectionString: url });
    await c.connect();
    await c.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await c.end();
    await migrate(url!, () => {});
    pool = new pg.Pool({ connectionString: url });
    db = createDb(pool);
    await pool.query(`
      INSERT INTO offices (id, kod, ad, tur, ogle_baslangic, ogle_bitis, saat_dilimi) VALUES
        (1, 'IST', 'İstanbul', 'OFIS', '12:00', '13:00', 'Europe/Istanbul'),
        (2, 'BOS', 'Boston', 'YURT_DISI', NULL, NULL, 'America/New_York')`);
    await pool.query(
      `INSERT INTO employees (id, crm_personel_id, ad_soyad, office_id, mesai_baslangic, mesai_bitis, saat_dilimi, ulke) VALUES
        ($1, 'CRM-1', 'Ali Kaya', 1, '09:00', '18:00', 'Europe/Istanbul', 'TR'),
        ($2, 'CRM-2', 'Ayşe Demir', 1, '09:00', '18:00', 'Europe/Istanbul', 'TR'),
        ($3, 'CRM-3', 'John Doe', 2, '09:00', '17:00', 'America/New_York', 'US'),
        ($4, 'CRM-ADMIN', 'Sistem Yöneticisi', NULL, NULL, NULL, 'Europe/Istanbul', 'TR'),
        ($5, 'CRM-4', 'Can Öz', 1, '09:00', '18:00', 'Europe/Istanbul', 'TR')`,
      [ali, ayse, boston, admin, can],
    );
    // Can'ın kayıtlı bilgisayarı yok (silinmiş olanı sayılmaz): ofis sessizliğinde beklenmez.
    await pool.query(
      `INSERT INTO devices (id, employee_id, platform, sahiplik, sertifika_parmakizi, aktif, silinme_zamani) VALUES
        ($1, $2, 'windows', 'SIRKET', 'p1', true, NULL), ($3, $4, 'linux', 'SIRKET', 'p2', true, NULL),
        ($5, $6, 'macos', 'SIRKET', 'p3', true, NULL), ($7, $8, 'windows', 'SIRKET', 'p4', false, now())`,
      [device, ali, randomUUID(), ayse, randomUUID(), boston, randomUUID(), can],
    );
    auth = await createTestAuth();
    app = await buildApp(db, { logger: false }, { userAuth: auth.userAuth, attachmentQuotaBytes: 1000 });
  });

  beforeEach(async () => {
    mailer = new FakeMailer();
    await pool.query(`DELETE FROM system_alarms; DELETE FROM agent_events; DELETE FROM holidays; DELETE FROM attachments;`);
  });

  afterAll(async () => {
    await app?.close();
    await pool?.end();
  });

  it("mesai içinde 15 dakika olay gelmeyen ofis için alarm açılır, bir kez bildirilir, olay gelince kapanır", async () => {
    await event(ali, "HEARTBEAT", at("10:10"));
    // 10:24: son olay 14 dakika önce, alarm yok.
    expect((await runHealthChecks(db, opts(), at("10:24"))).acilan).toEqual([]);

    const r = await runHealthChecks(db, opts(), at("10:30"));
    expect(r.acilan).toEqual([{ tur: "OFIS_SESSIZ", hedef: "IST" }]);
    expect(await openAlarms()).toEqual([{ tur: "OFIS_SESSIZ", hedef: "IST" }]);
    expect(mailer.sent).toHaveLength(1);
    expect(mailer.sent[0]).toMatchObject({ to: "bt@sirket.com", subject: expect.stringContaining("IST") });
    expect(mailer.sent[0]!.text).toContain("2 çalışan bekleniyor");
    // Alarm kişi adı taşımaz.
    expect(mailer.sent[0]!.text).not.toMatch(/Ali|Ayşe/);

    // Sürdükçe yeniden bildirilmez.
    expect((await runHealthChecks(db, opts(), at("10:31"))).acilan).toEqual([]);
    expect(mailer.sent).toHaveLength(1);

    await event(ayse, "UNLOCK", at("10:35"));
    const k = await runHealthChecks(db, opts(), at("10:36"));
    expect(k.kapanan).toEqual([{ tur: "OFIS_SESSIZ", hedef: "IST" }]);
    expect(await openAlarms()).toEqual([]);
    expect(mailer.sent.map((m) => m.subject)).toEqual([expect.stringContaining("15 dakika"), expect.stringContaining("kapandı")]);
  });

  it("mesai dışında, öğle arasında, mesainin ilk 15 dakikasında ve tatilde alarm açılmaz; yurt dışı izlenmez", async () => {
    for (const saat of ["08:00", "09:10", "12:20", "12:59", "18:30", "23:00"]) {
      expect((await runHealthChecks(db, opts(), at(saat))).acilan, saat).toEqual([]);
    }
    // Öğle arasının hemen ardından (13:00–13:15 arası beklenen değil, 13:15'te 15 dakika dolar).
    expect((await runHealthChecks(db, opts(), at("13:14"))).acilan).toEqual([]);
    expect((await runHealthChecks(db, opts(), at("13:15"))).acilan).toEqual([{ tur: "OFIS_SESSIZ", hedef: "IST" }]);
    // Mesai bitince açık alarm kapanır.
    expect((await runHealthChecks(db, opts(), at("18:05"))).kapanan).toEqual([{ tur: "OFIS_SESSIZ", hedef: "IST" }]);

    await pool.query(`INSERT INTO holidays (id, tarih, ad, tur, ulke) VALUES ($1, '2026-12-02', 'Deneme bayramı', 'RESMI', 'TR')`, [randomUUID()]);
    expect((await runHealthChecks(db, opts(), at("10:30"))).acilan).toEqual([]);
    // Boston'da (YURT_DISI) mesai saatinde olay yok, yine alarm yok.
    expect(await openAlarms()).toEqual([]);
  });

  it("ek deposu %80'i geçince alarm açılır, %75'in altına inince kapanır", async () => {
    const ek = (bayt: number) =>
      pool.query(
        `INSERT INTO attachments (id, kayit_turu, kayit_id, employee_id, yukleyen, dosya_adi, mime, boyut_bayt, sha256, depo_anahtari, kilit_bitis)
         VALUES ($1, 'GOREV', $2, $3, $3, 'a.pdf', 'application/pdf', $4, repeat('a', 64), $5, now() + interval '1 year') RETURNING id`,
        [randomUUID(), randomUUID(), ali, bayt, randomUUID()],
      );
    await event(ali, "HEARTBEAT", at("20:00"));
    await ek(790);
    expect((await runHealthChecks(db, opts(), at("20:01"))).acilan).toEqual([]);
    const { rows } = await ek(20);
    expect((await runHealthChecks(db, opts(), at("20:02"))).acilan).toEqual([{ tur: "DEPO_DOLULUK", hedef: "ekler" }]);
    expect(mailer.sent[0]!.subject).toContain("%80");

    // %76: eşiğin altında ama kapanma eşiğinin üstünde, açık kalır.
    await pool.query(`UPDATE attachments SET boyut_bayt = 760 WHERE boyut_bayt = 790`);
    await pool.query(`UPDATE attachments SET durum = 'IMHA' WHERE id = $1`, [rows[0]!.id]);
    expect((await runHealthChecks(db, opts(), at("20:03"))).kapanan).toEqual([]);
    await pool.query(`UPDATE attachments SET boyut_bayt = 700 WHERE boyut_bayt = 760`);
    expect((await runHealthChecks(db, opts(), at("20:04"))).kapanan).toEqual([{ tur: "DEPO_DOLULUK", hedef: "ekler" }]);
  });

  it("virüs tarayıcısı 5 dakika yanıt vermezse alarm açılır, yanıt verince kapanır", async () => {
    let ayakta = true;
    const scanner = new ScannerWatch(
      {
        ping: async () => {
          if (!ayakta) throw new Error("connect ECONNREFUSED");
        },
      },
      at("06:00"),
    );
    const o = () => ({ ...opts(), scanner });
    expect((await runHealthChecks(db, o(), at("06:01"))).acilan).toEqual([]);
    ayakta = false;
    // Son yanıt 06:01; 4 dakika sonra henüz alarm yok (clamd yeniden yüklenirken kısa kesinti olur).
    expect((await runHealthChecks(db, o(), at("06:05"))).acilan).toEqual([]);
    expect((await runHealthChecks(db, o(), at("06:06"))).acilan).toEqual([{ tur: "VIRUS_TARAYICI", hedef: "clamav" }]);
    expect(mailer.sent.at(-1)!.subject).toContain("ClamAV");
    expect(mailer.sent.at(-1)!.text).toContain("ECONNREFUSED");
    expect((await runHealthChecks(db, o(), at("06:07"))).acilan).toEqual([]);
    ayakta = true;
    expect((await runHealthChecks(db, o(), at("06:08"))).kapanan).toEqual([{ tur: "VIRUS_TARAYICI", hedef: "clamav" }]);

    // Açılıştan beri hiç yanıt yoksa süre açılıştan sayılır.
    const hicYok = new ScannerWatch({ ping: () => Promise.reject(new Error("yok")) }, at("07:00"));
    expect((await runHealthChecks(db, { ...opts(), scanner: hicYok }, at("07:04"))).acilan).toEqual([]);
    expect((await runHealthChecks(db, { ...opts(), scanner: hicYok }, at("07:05"))).acilan).toEqual([{ tur: "VIRUS_TARAYICI", hedef: "clamav" }]);
  });

  it("kurulum hazırlık listesi eksik ayarları, ağ adresi olmayan ofisi, cihazı olmayanları ve onaysız takvimi gösterir", async () => {
    const cfg = { alarmEmail: false, virusScan: null, backupExpected: false } as const;
    const liste = await readiness(db, cfg, at("10:00"));
    const by = Object.fromEntries(liste.map((m) => [m.kod, m]));
    expect(by.ALARM_EPOSTA).toMatchObject({ durum: "EKSIK" });
    expect(by.VIRUS_TARAMASI).toMatchObject({ durum: "EKSIK" });
    expect(by.YEDEK).toMatchObject({ durum: "UYARI" });
    expect(by.OFIS_AGI).toMatchObject({ durum: "UYARI", hedefler: [{ ad: "IST", sayi: 3 }] });
    expect(by.CIHAZSIZ_CALISAN).toMatchObject({
      durum: "UYARI",
      hedefler: [
        { ad: "IST", sayi: 1 },
        { ad: "ofissiz", sayi: 1 },
      ],
    });
    // Aralıkta gelecek yılın takvimi de istenir; bu yılınki onaysızsa EKSIK.
    expect(by.TATIL_TAKVIMI!.durum).toBe("EKSIK");
    expect(by.TATIL_TAKVIMI!.hedefler.map((h) => h.ad)).toEqual(["TR 2026", "US 2026", "TR 2027", "US 2027"]);
    // Önce EKSIK, sonra UYARI.
    expect(liste.map((m) => m.durum)).toEqual([...liste.map((m) => m.durum)].sort((a, b) => ["EKSIK", "UYARI", "TAMAM"].indexOf(a) - ["EKSIK", "UYARI", "TAMAM"].indexOf(b)));
    expect(JSON.stringify(liste)).not.toMatch(/Ali|Ayşe|Can|CRM-/);

    await pool.query(`UPDATE offices SET ag_gecidi_maclari = '{aa:bb:cc:dd:ee:ff}' WHERE kod = 'IST'`);
    await pool.query(
      `INSERT INTO holiday_calendars (yil, ulke, onaylayan, onay_zamani) VALUES (2026, 'TR', $1, now()), (2026, 'US', $1, now())`,
      [admin],
    );
    const sonra = Object.fromEntries(
      (await readiness(db, { alarmEmail: true, virusScan: "clamav", backupExpected: true }, at("10:00"))).map((m) => [m.kod, m]),
    );
    expect(sonra.ALARM_EPOSTA!.durum).toBe("TAMAM");
    expect(sonra.VIRUS_TARAMASI!.durum).toBe("TAMAM");
    expect(sonra.YEDEK!.durum).toBe("TAMAM");
    expect(sonra.OFIS_AGI!.durum).toBe("TAMAM");
    expect(sonra.TATIL_TAKVIMI).toMatchObject({ durum: "UYARI", hedefler: [{ ad: "TR 2027" }, { ad: "US 2027" }] });
    await pool.query(`UPDATE offices SET ag_gecidi_maclari = '{}' WHERE kod = 'IST'`);
    await pool.query(`DELETE FROM holiday_calendars`);
  });

  it("GET /admin/health yalnızca sistem yöneticisine açıktır ve kişi verisi döndürmez", async () => {
    const get = async (roller: string[]) =>
      app.inject({ method: "GET", url: "/api/v1/admin/health", headers: { authorization: `Bearer ${await auth.userToken("CRM-ADMIN", { roller })}` } });
    expect((await get(["IK"])).statusCode).toBe(403);

    // Mesai her saat sürsün ki ölçüm testin çalıştığı saatten bağımsız olsun.
    await pool.query(`UPDATE employees SET mesai_baslangic = '00:00', mesai_bitis = '23:59:59', calisma_gunleri = '{1,2,3,4,5,6,7}' WHERE id = $1`, [ali]);
    const ago = (dk: number) => new Date(Date.now() - dk * 60_000);
    await event(ali, "HEARTBEAT", ago(60));
    await event(ali, "HEARTBEAT", ago(30)); // 30 dakikalık kesinti
    await event(ali, "LOCK", ago(25)); // kilitli: kesinti değil
    await event(ali, "AGENT_STOP", ago(20));
    await runHealthChecks(db, opts(), at("10:30")); // IST alarmı (o güne göre)

    const res = await get(["SISTEM_YONETICISI"]);
    expect(res.statusCode).toBe(200);
    const h = res.json();
    expect(h.alarmlar.acik).toEqual([expect.objectContaining({ tur: "OFIS_SESSIZ", hedef: "IST", bitis: null })]);
    expect(h.ajan).toEqual({ heartbeat_kesintisi: 1, kesinti_olan_cihaz: 1, ajan_durdurma: 1 });
    expect(h.api.istek).toBeGreaterThan(0);
    expect(h.depo).toEqual({ kullanilan_bayt: 0, kota_bayt: 1000, oran: 0 });
    expect(h.imha).toEqual({ bekleyen_emir: 0, en_eski_emir: null, son_tamamlanan: null, suresi_dolan_kisi: 0, son_kisi_imhasi: null });
    expect(h.kuyruk.bekleyen_gun).toBeGreaterThanOrEqual(0);
    expect(JSON.stringify(h)).not.toMatch(/Ali|CRM-1|Ayşe/);
  });
});
