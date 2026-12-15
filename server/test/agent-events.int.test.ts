/**
 * Cihaz kaydı ve olay gönderimi, gerçek PostgreSQL'e karşı. TEST_DATABASE_URL tanımlı değilse atlanır.
 * Örnek: TEST_DATABASE_URL=postgres://postgres:gtts@localhost:55432/gtts_test pnpm test
 * Veritabanı her çalıştırmada sıfırlanır; üretim veritabanını vermeyin.
 */
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { issueDeviceCertificate } from "../src/auth/device-ca.js";
import { CompanyPool, createDb } from "../src/db/client.js";
import { migrate } from "../src/db/migrate.js";
import { addDays } from "../src/compute/tz.js";
import { openCollection } from "./helpers/toplama.js";
import {
  CERT_HEADER,
  certHeaderValue,
  createTestAuth,
  makeCsr,
  registerDevice,
  type RegisteredDevice,
  type TestAuth,
} from "./helpers/auth.js";

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)("ajan uç noktaları", () => {
  let pool: pg.Pool;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let auth: TestAuth;
  let device: RegisteredDevice;
  const employeeId = randomUUID();
  const otherId = randomUUID();

  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: url });
    await admin.connect();
    await admin.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await admin.end();
    await migrate(url!, () => {});

    pool = new CompanyPool({ connectionString: url });
    await pool.query(`INSERT INTO offices (id, ad, ag_gecidi_maclari) VALUES (1, 'Merkez', '{aa:bb:cc:dd:ee:ff}')`);
    await pool.query(
      `INSERT INTO employees (id, crm_personel_id, office_id) VALUES ($1, 'CRM-1', 1), ($2, 'CRM-2', 1)`,
      [employeeId, otherId],
    );
    auth = await createTestAuth();
    app = await buildApp(createDb(pool), { logger: false }, { userAuth: auth.userAuth, agentAuth: auth.agentAuth });
    device = await registerDevice(app, auth, "CRM-1", { cihaz_adi: "masa-01" });
  });

  afterAll(async () => {
    await app?.close();
    await pool?.end();
  });

  const now = () => new Date().toISOString();
  const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString();
  const heartbeat = () => ({
    device_id: device.deviceId,
    gonderim_zamani: now(),
    events: [{ event_uuid: randomUUID(), tip: "HEARTBEAT", cihaz_zamani: now() }],
  });
  const post = (payload: object, headers: Record<string, string> = device.headers) =>
    app.inject({ method: "POST", url: "/api/v1/agent/events", headers, payload });

  describe("POST /agent/register", () => {
    it("cihazı çalışana ve ofisine bağlar, sertifika parmak izini kaydeder", async () => {
      const { rows } = await pool.query(
        `SELECT employee_id, office_id, platform, sahiplik, cihaz_adi, aktif, sertifika_bitis > now() + interval '364 days' AS bir_yil
         FROM devices WHERE id = $1`,
        [device.deviceId],
      );
      expect(rows[0]).toEqual({
        employee_id: employeeId,
        office_id: 1,
        platform: "linux",
        sahiplik: "SIRKET",
        cihaz_adi: "masa-01",
        aktif: true,
        bir_yil: true,
      });
    });

    it("ajan token'ı olmadan ya da CRM ekranı token'ıyla kayıt yapılamaz", async () => {
      const payload = { csr: await makeCsr(), platform: "linux", sahiplik: "SIRKET" };
      const none = await app.inject({ method: "POST", url: "/api/v1/agent/register", payload });
      expect(none.statusCode).toBe(401);
      const screen = await app.inject({
        method: "POST",
        url: "/api/v1/agent/register",
        headers: { authorization: `Bearer ${await auth.userToken("CRM-1")}` },
        payload,
      });
      expect(screen.statusCode).toBe(401);
      const unknown = await app.inject({
        method: "POST",
        url: "/api/v1/agent/register",
        headers: { authorization: `Bearer ${await auth.agentToken("CRM-YOK")}` },
        payload,
      });
      expect(unknown.statusCode).toBe(403);
    });

    it("geçersiz CSR'yi 400 ile reddeder", async () => {
      const res = await app.inject({
        method: "POST",
        url: "/api/v1/agent/register",
        headers: { authorization: `Bearer ${await auth.agentToken("CRM-1")}` },
        payload: { csr: "-----BEGIN CERTIFICATE REQUEST-----\n" + "A".repeat(200) + "\n-----END CERTIFICATE REQUEST-----", platform: "linux", sahiplik: "SIRKET" },
      });
      expect(res.statusCode).toBe(400);
    });
  });

  describe("cihaz kimlik doğrulaması", () => {
    it("sertifika ya da token yoksa 401 döner", async () => {
      expect((await post(heartbeat(), { authorization: device.headers.authorization! })).statusCode).toBe(401);
      expect((await post(heartbeat(), { [CERT_HEADER]: device.headers[CERT_HEADER]! })).statusCode).toBe(401);
      expect((await post(heartbeat(), { ...device.headers, [CERT_HEADER]: "bozuk" })).statusCode).toBe(401);
    });

    it("başka bir çalışanın token'ını kabul etmez", async () => {
      const res = await post(heartbeat(), { ...device.headers, authorization: `Bearer ${await auth.agentToken("CRM-2")}` });
      expect(res.statusCode).toBe(403);
    });

    it("gövdedeki device_id sertifikadakiyle aynı olmalı", async () => {
      const other = await registerDevice(app, auth, "CRM-2");
      const res = await post({ ...heartbeat(), device_id: other.deviceId });
      expect(res.statusCode).toBe(403);
    });

    it("aynı CA'dan ama kayıtlı olmayan sertifikayı reddeder", async () => {
      const rogue = await issueDeviceCertificate(auth.agentAuth.ca, await makeCsr(), device.deviceId);
      const res = await post(heartbeat(), { ...device.headers, [CERT_HEADER]: certHeaderValue(rogue.certPem) });
      expect(res.statusCode).toBe(401);
    });

    it("devre dışı cihaz 403 alır", async () => {
      const off = await registerDevice(app, auth, "CRM-1");
      await pool.query(`UPDATE devices SET aktif = false WHERE id = $1`, [off.deviceId]);
      const res = await post({ ...heartbeat(), device_id: off.deviceId }, off.headers);
      expect(res.statusCode).toBe(403);
    });

    it("ayrılan çalışanın cihazı token'sız da yeniden kayıt kodu alır", async () => {
      await pool.query(`INSERT INTO employees (id, crm_personel_id, office_id) VALUES ($1, 'CRM-AYRILAN', 1)`, [randomUUID()]);
      const eski = await registerDevice(app, auth, "CRM-AYRILAN");
      await pool.query(`UPDATE employees SET aktif = false WHERE crm_personel_id = 'CRM-AYRILAN'`);
      const { authorization: _, ...tokensuz } = eski.headers;
      for (const headers of [eski.headers, tokensuz]) {
        const res = await post({ ...heartbeat(), device_id: eski.deviceId }, headers);
        expect(res.statusCode).toBe(403);
        expect(res.json()).toMatchObject({ kod: "CALISAN_KAYDI_KAPALI" });
      }
    });

    it("yapılandırma yoksa 503 döner", async () => {
      const bare = await buildApp(createDb(pool), { logger: false });
      const res = await bare.inject({ method: "POST", url: "/api/v1/agent/events", payload: heartbeat() });
      expect(res.statusCode).toBe(503);
      await bare.close();
    });
  });

  describe("GET /agent/config", () => {
    const config = (headers: Record<string, string>) =>
      app.inject({ method: "GET", url: "/api/v1/agent/config", headers });

    it("şirket cihazına da toplama penceresi verilir; boşta eşiği birimden ve üst birimden okunur", async () => {
      const res = await config(device.headers);
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({
        bosta_esigi_sn: 900,
        heartbeat_sn: 300,
        saat_dilimi: "Europe/Istanbul",
        sahiplik: "SIRKET",
      });
      expect(res.json().toplama_pencereleri).toEqual(expect.any(Array));

      const dept = randomUUID();
      const team = randomUUID();
      await pool.query(
        `INSERT INTO org_units (id, ad, tur, ust_birim_id, bosta_esigi_sn) VALUES ($1, 'Destek', 'DEPARTMAN', NULL, 600), ($2, 'Ekip', 'EKIP', $1, NULL)`,
        [dept, team],
      );
      await pool.query(`INSERT INTO unit_memberships (employee_id, unit_id, baslangic) VALUES ($1, $2, '2026-01-01')`, [employeeId, team]);
      expect((await config(device.headers)).json().bosta_esigi_sn).toBe(600);
    });

    it("sertifika olmadan 401 döner", async () => {
      expect((await config({ authorization: device.headers.authorization! })).statusCode).toBe(401);
    });
  });

  describe("kişisel cihaz", () => {
    let kisisel: RegisteredDevice;
    // Bugün (İstanbul) yerel saatle: pencere 08:00–20:00 (mesai 09:00–18:00).
    const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Istanbul" }).format(new Date());
    const local = (hhmm: string, gun = today) => new Date(`${gun}T${hhmm}:00+03:00`).toISOString();
    // Olaylar geçmişte olmalı (10 dakikadan fazla ileri tarihli olay atlanır): dünün saatleri kullanılır.
    const dun = addDays(today, -1);
    const send = (times: string[]) =>
      post(
        {
          device_id: kisisel.deviceId,
          gonderim_zamani: now(),
          events: times.map((t) => ({ event_uuid: randomUUID(), tip: "HEARTBEAT", cihaz_zamani: t })),
        },
        kisisel.headers,
      );

    beforeAll(async () => {
      await pool.query(
        `UPDATE employees SET mesai_baslangic = '09:00', mesai_bitis = '18:00', calisma_gunleri = '{1,2,3,4,5,6,7}' WHERE id = $1`,
        [otherId],
      );
      kisisel = await registerDevice(app, auth, "CRM-2", { sahiplik: "KISISEL" });
    });

    it("ayarlarda bugünün toplama penceresi bulunur", async () => {
      const res = await app.inject({ method: "GET", url: "/api/v1/agent/config", headers: kisisel.headers });
      const body = res.json();
      expect(body.sahiplik).toBe("KISISEL");
      expect(body.toplama_pencereleri).toContainEqual({ baslangic: local("08:00"), bitis: local("20:00") });
    });

    it("pencere dışındaki olayları kaydetmez", async () => {
      const res = await send([local("10:00", dun), local("21:30", dun), local("07:59", dun)]);
      expect(res.json()).toMatchObject({ kabul: 1, yok_sayilan: 2, tekrar: 0 });
    });

    it("resmi tatilde hiç olay kaydetmez", async () => {
      await pool.query(
        `INSERT INTO holidays (id, tarih, ad, tur) VALUES ($1, $2, 'Test tatili', 'RESMI'), ($3, $4, 'Test tatili', 'RESMI')`,
        [randomUUID(), today, randomUUID(), dun],
      );
      const res = await send([local("11:00", dun)]);
      expect(res.json()).toMatchObject({ kabul: 0, yok_sayilan: 1 });
      const cfg = (await app.inject({ method: "GET", url: "/api/v1/agent/config", headers: kisisel.headers })).json();
      expect(cfg.toplama_pencereleri).not.toContainEqual({ baslangic: local("08:00"), bitis: local("20:00") });
    });

    it("Güne başla toplamayı açar (tatilde bile), Günü kapat yeniden kapatır", async () => {
      const simdi = () => new Date().toISOString();
      const start = await app.inject({ method: "POST", url: "/api/v1/agent/day/bugun/start", headers: kisisel.headers });
      expect(start.statusCode).toBe(200);
      expect((await send([simdi()])).json()).toMatchObject({ kabul: 1, yok_sayilan: 0 });

      const close = await app.inject({
        method: "POST",
        url: `/api/v1/agent/day/bugun/close`,
        headers: kisisel.headers,
        payload: { durumlar: [] },
      });
      expect(close.statusCode).toBe(200);
      expect((await send([simdi()])).json()).toMatchObject({ kabul: 0, yok_sayilan: 1 });
    });
  });

  describe("POST /agent/events", () => {
    // Bu testler toplama penceresiyle ilgili değil: olaylar günün her saatinde kabul edilsin.
    beforeAll(() => openCollection(pool, [employeeId]));
    afterAll(() => pool.query(`DELETE FROM collection_overrides WHERE employee_id = $1 AND tur = 'BASLAT' AND device_id IS NULL`, [employeeId]));

    it("olayları kabul eder ve tekrar gönderimde çift kayıt oluşturmaz", async () => {
      const events = [
        { event_uuid: randomUUID(), tip: "UNLOCK", cihaz_zamani: minutesAgo(40) },
        { event_uuid: randomUUID(), tip: "IDLE_START", cihaz_zamani: minutesAgo(30) },
        { event_uuid: randomUUID(), tip: "IDLE_END", cihaz_zamani: minutesAgo(5) },
      ];
      const payload = { device_id: device.deviceId, gonderim_zamani: now(), ag_gecidi_mac: "AA:BB:CC:DD:EE:FF", events };

      const first = await post(payload);
      expect(first.statusCode).toBe(202);
      const body = first.json();
      expect(body).toMatchObject({ kabul: 3, tekrar: 0, saat_sapmasi: false });
      expect(body.siniflandir).toHaveLength(1);

      const again = await post(payload);
      expect(again.json()).toMatchObject({ kabul: 0, tekrar: 3, siniflandir: [] });

      const { rows } = await pool.query(
        `SELECT count(*)::int AS n, bool_and(ag_eslesti) AS eslesti, bool_or(gecikmeli) AS gecikmeli
         FROM agent_events WHERE device_id = $1 AND tip <> 'HEARTBEAT'`,
        [device.deviceId],
      );
      expect(rows[0]).toEqual({ n: 3, eslesti: true, gecikmeli: true });
    });

    it("toplantıyla çakışan boşta kalma için mola penceresi istemez", async () => {
      await pool.query(
        `INSERT INTO calendar_events (id, employee_id, harici_id, kaynak, baslangic, bitis)
         VALUES ($1, $2, 'm1', 'ajan', now() - interval '25 minutes', now() - interval '5 minutes')`,
        [randomUUID(), employeeId],
      );
      const res = await post({
        device_id: device.deviceId,
        gonderim_zamani: now(),
        events: [
          { event_uuid: randomUUID(), tip: "LOCK", cihaz_zamani: minutesAgo(24) },
          { event_uuid: randomUUID(), tip: "UNLOCK", cihaz_zamani: minutesAgo(4) },
        ],
      });
      expect(res.json()).toMatchObject({ kabul: 2, siniflandir: [] });
    });

    it("saat sapmasını gönderim anında ölçer", async () => {
      const res = await post({
        device_id: device.deviceId,
        gonderim_zamani: minutesAgo(3),
        events: [{ event_uuid: randomUUID(), tip: "HEARTBEAT", cihaz_zamani: minutesAgo(3) }],
      });
      expect(res.json()).toMatchObject({ kabul: 1, saat_sapmasi: true });
    });

    it("ağ yokken saati geri alınan bilgisayarın olayını açılış sayacından gerçek zamanıyla kaydeder", async () => {
      // 09:30'da kilit açıldı ama bilgisayar saati 35 dk geri alınmıştı (08:55 gösteriyordu); sonra saat
      // düzeltilip 40 dk sonra gönderildi. Gönderim anında saat doğru olduğu için eski ölçü sapma görmezdi.
      const calisma = randomUUID();
      const gercek = Date.now() - 40 * 60_000;
      const sahte = new Date(gercek - 35 * 60_000).toISOString();
      const dogru = randomUUID();
      const kurcalanan = randomUUID();
      const eski = randomUUID();
      const res = await post({
        device_id: device.deviceId,
        gonderim_zamani: now(),
        sayac: { calisma, ms: 10_000_000 },
        events: [
          // Saati doğru olan olay: gerçek zaman bildirilenle uyuşur.
          { event_uuid: dogru, tip: "LOCK", cihaz_zamani: new Date(Date.now() - 5 * 60_000).toISOString(), sayac: { calisma, ms: 10_000_000 - 5 * 60_000 } },
          { event_uuid: kurcalanan, tip: "UNLOCK", cihaz_zamani: sahte, sayac: { calisma, ms: 10_000_000 - 40 * 60_000 } },
          // Önceki çalışmadan kalan olay: gerçek zamanı hesaplanamaz.
          { event_uuid: eski, tip: "LOGON", cihaz_zamani: minutesAgo(50), sayac: { calisma: randomUUID(), ms: 5 } },
        ],
      });
      expect(res.json()).toMatchObject({ kabul: 3, saat_sapmasi: false });
      const { rows } = await pool.query(
        `SELECT event_uuid::text AS id, cihaz_zamani, bildirilen_zaman, zaman_dogrulandi, saat_sapmasi, gecikmeli
           FROM agent_events WHERE event_uuid = ANY($1::uuid[])`,
        [[dogru, kurcalanan, eski]],
      );
      const by = Object.fromEntries(rows.map((r) => [r.id, r]));
      expect(by[dogru]).toMatchObject({ zaman_dogrulandi: true, bildirilen_zaman: null, saat_sapmasi: false, gecikmeli: false });
      expect(by[kurcalanan]).toMatchObject({ zaman_dogrulandi: true, saat_sapmasi: true, gecikmeli: true });
      expect(Math.abs(by[kurcalanan].cihaz_zamani.getTime() - gercek)).toBeLessThan(5_000);
      expect(by[kurcalanan].bildirilen_zaman.toISOString()).toBe(sahte);
      expect(by[eski]).toMatchObject({ zaman_dogrulandi: false, bildirilen_zaman: null, gecikmeli: true });
    });

    it("geçersiz gövdeyi 400 ile döner", async () => {
      const invalid = await post({ device_id: device.deviceId, gonderim_zamani: now(), events: [] });
      expect(invalid.statusCode).toBe(400);
    });

    it("olayları tek tek doğrular: geçersiz, 14 günden eski ve 10 dakikadan ileri olanı atlar, öbürlerini kaydeder", async () => {
      const iyi = randomUUID();
      const eski = randomUUID();
      const ileri = randomUUID();
      const bozuk = randomUUID();
      const res = await post({
        device_id: device.deviceId,
        gonderim_zamani: now(),
        events: [
          { event_uuid: iyi, tip: "HEARTBEAT", cihaz_zamani: minutesAgo(2) },
          { event_uuid: eski, tip: "HEARTBEAT", cihaz_zamani: minutesAgo(15 * 24 * 60) },
          { event_uuid: ileri, tip: "HEARTBEAT", cihaz_zamani: minutesAgo(-11) },
          { event_uuid: bozuk, tip: "YOK_BOYLE", cihaz_zamani: minutesAgo(1) },
          { tip: "HEARTBEAT" },
          // Sınırların içi kabul edilir.
          { event_uuid: randomUUID(), tip: "HEARTBEAT", cihaz_zamani: minutesAgo(13 * 24 * 60) },
          { event_uuid: randomUUID(), tip: "HEARTBEAT", cihaz_zamani: minutesAgo(-9) },
        ],
      });
      expect(res.statusCode).toBe(202);
      const body = res.json();
      expect(body).toMatchObject({ kabul: 3, tekrar: 0, yok_sayilan: 0 });
      expect(body.atlanan).toEqual([
        { event_uuid: eski, neden: "Olay kabul süresinden (14 gün) eski" },
        { event_uuid: ileri, neden: "Olay zamanı 10 dakikadan fazla ileride" },
        { event_uuid: bozuk, neden: "Geçersiz olay (tip)" },
        { event_uuid: null, neden: "Geçersiz olay (event_uuid, cihaz_zamani)" },
      ]);
      const { rows } = await pool.query(`SELECT event_uuid FROM agent_events WHERE event_uuid = ANY($1::uuid[])`, [[iyi, eski, ileri, bozuk]]);
      expect(rows.map((r) => r.event_uuid)).toEqual([iyi]);

      // Hepsi atlanırsa da 202; atlanan yoksa alan gelmez.
      const hepsi = await post({ device_id: device.deviceId, gonderim_zamani: now(), events: [{ event_uuid: randomUUID(), tip: "HEARTBEAT", cihaz_zamani: "2020-01-01T00:00:00Z" }] });
      expect(hepsi.statusCode).toBe(202);
      expect(hepsi.json()).toMatchObject({ kabul: 0, tekrar: 0, atlanan: [expect.objectContaining({ neden: "Olay kabul süresinden (14 gün) eski" })] });
      expect(Object.keys((await post(heartbeat())).json())).not.toContain("atlanan");
    });
  });

  describe("mesai pencereleri ve bu bilgisayarın sahipliği", () => {
    const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Istanbul" }).format(new Date());
    const local = (hhmm: string, gun = today) => new Date(`${gun}T${hhmm}:00+03:00`).toISOString();
    const config = async () => (await app.inject({ method: "GET", url: "/api/v1/agent/config", headers: device.headers })).json();
    const sahiplik = (body: unknown) =>
      app.inject({ method: "PUT", url: "/api/v1/agent/device/ownership", headers: device.headers, payload: body as object });

    beforeAll(async () => {
      await pool.query(
        `UPDATE employees SET mesai_baslangic = '09:00', mesai_bitis = '18:00', calisma_gunleri = '{1,2,3,4,5,6,7}' WHERE id = $1`,
        [employeeId],
      );
      // Kişisel cihaz testindeki bugünkü tatil kaldırılır (tatilde mesai penceresi yoktur).
      await pool.query(`DELETE FROM holidays WHERE ad = 'Test tatili'`);
    });

    it("şirket cihazına da toplama ve mesai penceresi verilir (mesaiden 1 saat önce – 2 saat sonra)", async () => {
      const cfg = await config();
      expect(cfg.toplama_pencereleri).toContainEqual({ baslangic: local("08:00"), bitis: local("20:00") });
      expect(cfg.mesai_pencereleri).toContainEqual({ baslangic: local("08:00"), bitis: local("20:00") });
    });

    it("şirket cihazında da pencere dışındaki olaylar kaydedilmez (9 Aralık 2026: mesai dışında izlenmez)", async () => {
      const dun = addDays(today, -1);
      const res = await post({
        device_id: device.deviceId,
        gonderim_zamani: now(),
        events: ["10:00", "21:30", "07:59"].map((t) => ({ event_uuid: randomUUID(), tip: "HEARTBEAT", cihaz_zamani: local(t, dun) })),
      });
      expect(res.json()).toMatchObject({ kabul: 1, yok_sayilan: 2, tekrar: 0 });
    });

    it("çalışan sahipliği masaüstünden değiştirir; denetim kaydına yazılır", async () => {
      const res = await sahiplik({ sahiplik: "KISISEL" });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ sahiplik: "KISISEL", degisti: true });
      const cfg = await config();
      expect(cfg.sahiplik).toBe("KISISEL");
      expect(cfg.toplama_pencereleri).toContainEqual({ baslangic: local("08:00"), bitis: local("20:00") });
      const { rows } = await pool.query(`SELECT yapan, hedef, ayrinti FROM audit_log WHERE islem = 'CIHAZ_SAHIPLIK'`);
      expect(rows).toEqual([
        { yapan: employeeId, hedef: `device:${device.deviceId}`, ayrinti: { eski: "SIRKET", yeni: "KISISEL", kaynak: "MASAUSTU" } },
      ]);

      expect((await sahiplik({ sahiplik: "KISISEL" })).json()).toEqual({ sahiplik: "KISISEL", degisti: false });
      expect((await sahiplik({ sahiplik: "BASKA" })).statusCode).toBe(400);
      expect((await sahiplik({ sahiplik: "SIRKET" })).json()).toEqual({ sahiplik: "SIRKET", degisti: true });
      // Sahiplik toplama kuralını değiştirmez: pencere aynı kalır.
      expect((await config()).toplama_pencereleri).toContainEqual({ baslangic: local("08:00"), bitis: local("20:00") });
      const kayit = await pool.query(`SELECT count(*)::int AS n FROM audit_log WHERE islem = 'CIHAZ_SAHIPLIK'`);
      expect(kayit.rows[0].n).toBe(2);
    });

    it("günü kapatınca bugünün mesai penceresi kapanış anında biter", async () => {
      const close = await app.inject({
        method: "POST",
        url: "/api/v1/agent/day/bugun/close",
        headers: device.headers,
        payload: { durumlar: [] },
      });
      expect(close.statusCode).toBe(200);
      const sonra = new Date(Date.now() + 1000).toISOString();
      const cfg = await config();
      expect(cfg.mesai_pencereleri).not.toContainEqual({ baslangic: local("08:00"), bitis: local("20:00") });
      const bugunku = cfg.mesai_pencereleri.filter(
        (w: { baslangic: string; bitis: string }) => w.baslangic < local("20:00") && w.bitis > local("08:00"),
      );
      for (const w of bugunku) expect(w.bitis <= sonra).toBe(true);
      // Yarının penceresi yerinde durur.
      expect(cfg.mesai_pencereleri.some((w: { baslangic: string }) => w.baslangic > local("20:00"))).toBe(true);
    });
  });
});
