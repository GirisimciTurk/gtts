/**
 * Sertifika yenileme ve yönetim uçları (cihazlar, ofisler). TEST_DATABASE_URL yoksa atlanır.
 */
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { CompanyPool, createDb } from "../src/db/client.js";
import { migrate } from "../src/db/migrate.js";
import { CERT_HEADER, certHeaderValue, createTestAuth, makeCsr, registerDevice, type RegisteredDevice, type TestAuth } from "./helpers/auth.js";
import { openCollection } from "./helpers/toplama.js";

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)("yenileme ve yönetim", () => {
  let pool: pg.Pool;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let auth: TestAuth;
  let dev: RegisteredDevice;
  const admin = randomUUID();

  const heartbeat = (d: RegisteredDevice, headers = d.headers) =>
    app.inject({
      method: "POST",
      url: "/api/v1/agent/events",
      headers,
      payload: { device_id: d.deviceId, gonderim_zamani: new Date().toISOString(), events: [{ event_uuid: randomUUID(), tip: "HEARTBEAT", cihaz_zamani: new Date().toISOString() }] },
    });
  const asAdmin = async (method: "GET" | "POST" | "PUT", path: string, payload?: object, roller = ["SISTEM_YONETICISI"]) =>
    app.inject({ method, url: `/api/v1${path}`, headers: { authorization: `Bearer ${await auth.userToken("CRM-ADMIN", { roller })}` }, ...(payload ? { payload } : {}) });

  beforeAll(async () => {
    const c = new pg.Client({ connectionString: url });
    await c.connect();
    await c.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await c.end();
    await migrate(url!, () => {});
    pool = new CompanyPool({ connectionString: url });
    await pool.query(`INSERT INTO employees (id, crm_personel_id, ad_soyad) VALUES ($1, 'CRM-1', 'Ali Kaya'), ($2, 'CRM-ADMIN', 'Sistem Yöneticisi')`, [randomUUID(), admin]);
    auth = await createTestAuth();
    app = await buildApp(createDb(pool), { logger: false }, { userAuth: auth.userAuth, agentAuth: auth.agentAuth });
    await openCollection(pool);
    dev = await registerDevice(app, auth, "CRM-1", { cihaz_adi: "masa-01" });
  });

  afterAll(async () => {
    await app?.close();
    await pool?.end();
  });

  it("sertifika yenilenir; eski sertifika bir sonraki yenilemeye kadar geçerli kalır", async () => {
    const renew = async (headers: Record<string, string>) =>
      app.inject({ method: "POST", url: "/api/v1/agent/renew", headers, payload: { csr: await makeCsr() } });
    const r1 = await renew(dev.headers);
    expect(r1.statusCode).toBe(200);
    expect(r1.json().device_id).toBe(dev.deviceId);
    const yeni = { ...dev.headers, [CERT_HEADER]: certHeaderValue(r1.json().sertifika) };

    expect((await heartbeat(dev, yeni)).statusCode).toBe(202);
    expect((await heartbeat(dev)).statusCode).toBe(202); // eski: yanıt kaybolduysa ajan dışarıda kalmaz

    const r2 = await renew(yeni);
    expect(r2.statusCode).toBe(200);
    expect((await heartbeat(dev)).statusCode).toBe(401); // ilk sertifika artık geçersiz
    expect((await heartbeat(dev, yeni)).statusCode).toBe(202);
    dev = { ...dev, headers: { ...dev.headers, [CERT_HEADER]: certHeaderValue(r2.json().sertifika) } };
  });

  it("yönetim uçları yalnızca sistem yöneticisine açıktır", async () => {
    expect((await asAdmin("GET", "/admin/devices", undefined, [])).statusCode).toBe(403);
    expect((await asAdmin("GET", "/admin/devices", undefined, ["IK"])).statusCode).toBe(403);
    const res = await asAdmin("GET", "/admin/devices");
    expect(res.statusCode).toBe(200);
    expect(res.json().cihazlar).toEqual([
      expect.objectContaining({ id: dev.deviceId, sahip: { crm_personel_id: "CRM-1", ad_soyad: "Ali Kaya" }, cihaz_adi: "masa-01", aktif: true }),
    ]);
  });

  it("devre dışı cihaz anında reddedilir; etkinleştirilince döner; denetim kaydı yazılır", async () => {
    expect((await asAdmin("POST", `/admin/devices/${dev.deviceId}/disable`, { gerekce: "Bilgisayar değişti" })).statusCode).toBe(204);
    expect((await heartbeat(dev)).statusCode).toBe(403);
    expect((await asAdmin("POST", `/admin/devices/${dev.deviceId}/enable`)).statusCode).toBe(204);
    expect((await heartbeat(dev)).statusCode).toBe(202);
    expect((await asAdmin("POST", `/admin/devices/${randomUUID()}/disable`, { gerekce: "yok" })).statusCode).toBe(404);

    const { rows } = await pool.query(`SELECT yapan, islem, ayrinti FROM audit_log ORDER BY id`);
    expect(rows.map((r) => r.islem)).toEqual(["CIHAZ_DEVRE_DISI", "CIHAZ_ETKIN"]);
    expect(rows[0]).toMatchObject({ yapan: admin, ayrinti: { gerekce: "Bilgisayar değişti" } });
  });

  it("uzaktan komut: ret kodu cihaza token'sız da ulaşır, ulaştığı an ve son bağlantı listede görünür", async () => {
    const cihaz = async (d = dev) => (await asAdmin("GET", "/admin/devices")).json().cihazlar.find((c: { id: string }) => c.id === d.deviceId);
    expect((await heartbeat(dev)).statusCode).toBe(202);
    expect(await cihaz()).toMatchObject({ durum: "ETKIN", komut_iletildi: null, son_baglanti: expect.any(String) });

    await asAdmin("POST", `/admin/devices/${dev.deviceId}/disable`, { gerekce: "Kayıp bilgisayar" });
    expect(await cihaz()).toMatchObject({ durum: "DEVRE_DISI", aktif: false, komut_iletildi: null });
    // Oturumu bitmiş ajan (token yok) da komutu alır: yalnızca sertifika gerekir.
    const { authorization: _, ...tokensuz } = dev.headers;
    const res = await heartbeat(dev, tokensuz);
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ kod: "CIHAZ_DEVRE_DISI" });
    expect((await cihaz()).komut_iletildi).toEqual(expect.any(String));

    // Yeniden etkinleştirme komut durumunu sıfırlar.
    await asAdmin("POST", `/admin/devices/${dev.deviceId}/enable`);
    expect(await cihaz()).toMatchObject({ durum: "ETKIN", komut_iletildi: null });
    expect((await heartbeat(dev)).statusCode).toBe(202);
  });

  it("silinen cihaz 410 alır, geri getirilemez; geçmiş olaylar kalır", async () => {
    const ikinci = await registerDevice(app, auth, "CRM-1", { cihaz_adi: "dizustu-02" });
    expect((await heartbeat(ikinci)).statusCode).toBe(202);
    expect((await asAdmin("POST", `/admin/devices/${ikinci.deviceId}/delete`, { gerekce: "x" })).statusCode).toBe(400);
    expect((await asAdmin("POST", `/admin/devices/${ikinci.deviceId}/delete`, { gerekce: "Çalışan ayrıldı" })).statusCode).toBe(204);

    const res = await heartbeat(ikinci);
    expect(res.statusCode).toBe(410);
    expect(res.json()).toMatchObject({ kod: "CIHAZ_SILINDI" });
    const liste = (await asAdmin("GET", "/admin/devices")).json().cihazlar;
    expect(liste.at(-1)).toMatchObject({
      id: ikinci.deviceId,
      durum: "SILINDI",
      aktif: false,
      silinme_gerekce: "Çalışan ayrıldı",
      komut_iletildi: expect.any(String),
    });

    for (const islem of ["enable", "disable"]) {
      expect((await asAdmin("POST", `/admin/devices/${ikinci.deviceId}/${islem}`, { gerekce: "geri al" })).statusCode).toBe(409);
    }
    expect((await asAdmin("POST", `/admin/devices/${ikinci.deviceId}/delete`, { gerekce: "yine" })).statusCode).toBe(409);
    expect((await asAdmin("POST", `/admin/devices/${randomUUID()}/delete`, { gerekce: "yok" })).statusCode).toBe(404);

    const { rows } = await pool.query(`SELECT count(*)::int AS n FROM agent_events WHERE device_id = $1`, [ikinci.deviceId]);
    expect(rows[0].n).toBe(1);
    const denetim = await pool.query(`SELECT ayrinti FROM audit_log WHERE islem = 'CIHAZ_SILINDI' AND hedef = $1`, [`device:${ikinci.deviceId}`]);
    expect(denetim.rows).toEqual([{ ayrinti: { gerekce: "Çalışan ayrıldı" } }]);
  });

  it("ofis kod ile eklenir ve güncellenir; MAC küçük harfe çevrilir", async () => {
    const ofis = { ad: "İstanbul", tur: "OFIS", ag_gecidi_maclari: ["A4:5E:60:11:22:33"], ogle_baslangic: "12:00", ogle_bitis: "14:00", saat_dilimi: "Europe/Istanbul", mudur_crm_personel_id: "CRM-1" };
    const put = await asAdmin("PUT", "/admin/offices/IST", ofis);
    expect(put.statusCode).toBe(200);
    expect(put.json().ag_gecidi_maclari).toEqual(["a4:5e:60:11:22:33"]);
    await asAdmin("PUT", "/admin/offices/IST", { ...ofis, ad: "İstanbul Merkez", mudur_crm_personel_id: null });
    expect((await asAdmin("GET", "/admin/offices")).json().ofisler).toEqual([
      { kod: "IST", ad: "İstanbul Merkez", tur: "OFIS", ag_gecidi_maclari: ["a4:5e:60:11:22:33"], ogle_baslangic: "12:00", ogle_bitis: "14:00", saat_dilimi: "Europe/Istanbul", mudur_crm_personel_id: null },
    ]);
    expect((await asAdmin("PUT", "/admin/offices/X", { ...ofis, saat_dilimi: "Mars/Olympus" })).statusCode).toBe(400);
    expect((await asAdmin("PUT", "/admin/offices/X", { ...ofis, ag_gecidi_maclari: ["zz"] })).statusCode).toBe(400);
  });

  it("ofis ağı önerisi: isteyenin şu anki ağı ve en az 3 çalışanın ortak ağı; ofisteki adres ve ev ağı önerilmez", async () => {
    const send = (d: RegisteredDevice, mac: string) =>
      app.inject({
        method: "POST",
        url: "/api/v1/agent/events",
        headers: d.headers,
        payload: { device_id: d.deviceId, gonderim_zamani: new Date().toISOString(), ag_gecidi_mac: mac, events: [{ event_uuid: randomUUID(), tip: "HEARTBEAT", cihaz_zamani: new Date().toISOString() }] },
      });
    const { rows: [ist] } = await pool.query(`SELECT id FROM offices WHERE kod = 'IST'`);
    const kisiler = [randomUUID(), randomUUID()];
    for (const [i, k] of kisiler.entries()) await pool.query(`INSERT INTO employees (id, crm_personel_id, office_id) VALUES ($1, $2, $3)`, [k, `CRM-O${i}`, ist.id]);
    await pool.query(`UPDATE employees SET office_id = $1 WHERE crm_personel_id IN ('CRM-1', 'CRM-ADMIN')`, [ist.id]);
    const benimCihaz = await registerDevice(app, auth, "CRM-ADMIN");
    await pool.query(`UPDATE devices SET office_id = $1`, [ist.id]);

    // Ofis listesindeki ağ kaydedilmez; listede olmayan kaydedilir (gün başına bir satır).
    expect((await send(dev, "A4:5E:60:11:22:33")).statusCode).toBe(202);
    expect((await send(dev, "02:00:00:00:00:01")).statusCode).toBe(202);
    expect((await send(dev, "02:00:00:00:00:01")).statusCode).toBe(202);
    expect((await pool.query(`SELECT mac::text FROM office_network_sightings`)).rows).toEqual([{ mac: "02:00:00:00:00:01" }]);

    // Yönetici bilgisayarı: şu anki ağ olarak önerilir (kendi verisi).
    expect((await send(benimCihaz, "02:00:00:00:00:02")).statusCode).toBe(202);
    // Ortak ağ: 3 farklı kişi; ev ağı: tek kişi.
    for (const k of kisiler) await pool.query(`INSERT INTO office_network_sightings VALUES ($1, '02:00:00:00:00:01', $2, current_date - 3)`, [ist.id, k]);
    await pool.query(`INSERT INTO office_network_sightings VALUES ($1, '02:00:00:00:00:09', $2, current_date - 1)`, [ist.id, kisiler[0]]);
    // 30 günden eski görülmeler sayılmaz.
    await pool.query(`INSERT INTO office_network_sightings VALUES ($1, '02:00:00:00:00:09', $2, current_date - 40), ($1, '02:00:00:00:00:09', $3, current_date - 40)`, [ist.id, kisiler[1], admin]);

    expect((await asAdmin("GET", "/admin/my-network")).json()).toMatchObject({ benim: { mac: "02:00:00:00:00:02" } });
    const res = await asAdmin("GET", "/admin/offices/IST/network-suggestions");
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      benim: { mac: "02:00:00:00:00:02" },
      oneriler: [{ mac: "02:00:00:00:00:01", kisi_sayisi: 3, gun_sayisi: 2 }],
      esik: 3,
    });
    expect((await asAdmin("GET", "/admin/offices/IST/network-suggestions", undefined, ["IK"])).statusCode).toBe(403);
    expect((await asAdmin("GET", "/admin/offices/YOK/network-suggestions")).statusCode).toBe(404);

    // Önerilen ağ ofise eklenince öneriden düşer.
    const { ad, tur, ogle_baslangic, ogle_bitis, saat_dilimi } = (await asAdmin("GET", "/admin/offices")).json().ofisler[0];
    await asAdmin("PUT", "/admin/offices/IST", { ad, tur, ogle_baslangic, ogle_bitis, saat_dilimi, mudur_crm_personel_id: null, ag_gecidi_maclari: ["a4:5e:60:11:22:33", "02:00:00:00:00:01", "02:00:00:00:00:02"] });
    expect((await asAdmin("GET", "/admin/offices/IST/network-suggestions")).json()).toMatchObject({ benim: null, oneriler: [] });
  });
});
