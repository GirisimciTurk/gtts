/**
 * "Verilerimi indir" (GET /me/export, KVKK m.11), gerçek PostgreSQL'e karşı. TEST_DATABASE_URL yoksa atlanır.
 */
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { PersonalDataExport } from "@gtts/api";
import { buildApp } from "../src/app.js";
import { CompanyPool, createDb } from "../src/db/client.js";
import { migrate } from "../src/db/migrate.js";
import { NOT_EXPORTED, SECTIONS } from "../src/personal-data.js";
import { createTestAuth, registerDevice, type RegisteredDevice, type TestAuth } from "./helpers/auth.js";
import { openCollection } from "./helpers/toplama.js";

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)("verilerimi indir", () => {
  let pool: pg.Pool;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let auth: TestAuth;
  let laptop: RegisteredDevice;
  const ayse = randomUUID();
  const ali = randomUUID();

  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: url });
    await admin.connect();
    await admin.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await admin.end();
    await migrate(url!, () => {});

    pool = new CompanyPool({ connectionString: url });
    await pool.query(
      `INSERT INTO employees (id, crm_personel_id, ad_soyad, eposta) VALUES
         ($1, 'P-0001', 'Ayşe Yılmaz', 'ayse@ornek.com'), ($2, 'P-0002', 'Ali Demir', 'ali@ornek.com')`,
      [ayse, ali],
    );
    auth = await createTestAuth();
    app = await buildApp(createDb(pool), { logger: false }, { userAuth: auth.userAuth, agentAuth: auth.agentAuth });
    await openCollection(pool);
    laptop = await registerDevice(app, auth, "P-0001", { cihaz_adi: "dizustu" });
    await registerDevice(app, auth, "P-0002", { cihaz_adi: "ali-pc" });

    const res = await app.inject({
      method: "POST",
      url: "/api/v1/agent/events",
      headers: laptop.headers,
      payload: {
        device_id: laptop.deviceId,
        gonderim_zamani: new Date().toISOString(),
        events: [{ event_uuid: randomUUID(), tip: "HEARTBEAT", cihaz_zamani: new Date().toISOString() }],
      },
    });
    expect(res.statusCode).toBe(202);

    await pool.query(
      `INSERT INTO notifications (alici_id, tur, anahtar, baslik, govde) VALUES
         ($1, 'GOREV', 'gorev:1', 'Yeni görev', 'Rapor hazırla'), ($2, 'GOREV', 'gorev:2', 'Ali için', 'Ali''nin görevi')`,
      [ayse, ali],
    );
    // Ayşe, Ali'nin iznini onayladı: Ali'nin verisi, Ayşe'nin dosyasına girmez.
    await pool.query(
      `INSERT INTO leave_requests (id, employee_id, leave_type_id, baslangic, bitis, durum, talep_eden, onaylayan, not_metni)
       VALUES ($1, $2, 1, '2026-12-10', '2026-12-11', 'ONAYLANDI', $2, $3, 'Ali''nin gizli notu')`,
      [randomUUID(), ali, ayse],
    );
    // Ali, Ayşe'nin verisini görüntüledi (Ayşe görür); Ayşe, Ali'ninkini görüntüledi (Ayşe'nin dosyasına girmez).
    await pool.query(
      `INSERT INTO access_log (goruntuleyen, hedef_employee, kapsam, gerekce) VALUES ($1, $2, 'GUNLUK', 'ekip'), ($2, $1, 'GUNLUK', 'merak')`,
      [ali, ayse],
    );
  });

  afterAll(async () => {
    await app?.close();
    await pool?.end();
  });

  const indir = async (crm: string) => {
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/me/export",
      headers: { authorization: `Bearer ${await auth.userToken(crm)}` },
    });
    expect(res.statusCode, res.body).toBe(200);
    return { res, body: res.json() as PersonalDataExport };
  };
  const bolum = (b: PersonalDataExport, ad: string) => b.bolumler.find((x) => x.ad === ad)!.satirlar;

  it("kişinin kendi kayıtları tek dosyada; dosya adı ve denetim kaydı", async () => {
    const { res, body } = await indir("P-0001");
    expect(res.headers["content-disposition"]).toMatch(/^attachment; filename="gtts-verilerim-P-0001-\d{4}-\d{2}-\d{2}\.json"$/);
    expect(body.bicim).toBe("gtts-kisisel-veri/1");
    expect(body.kisi).toMatchObject({ id: ayse, crm_personel_id: "P-0001", ad_soyad: "Ayşe Yılmaz", eposta: "ayse@ornek.com" });
    expect(body.bolumler.map((b) => b.ad)).toEqual(SECTIONS.map((s) => s.ad));

    expect(bolum(body, "cihazlar")).toEqual([expect.objectContaining({ id: laptop.deviceId, cihaz_adi: "dizustu" })]);
    expect(bolum(body, "ajan_olaylari")).toEqual([expect.objectContaining({ tip: "HEARTBEAT", device_id: laptop.deviceId })]);
    expect(bolum(body, "bildirimler")).toEqual([expect.objectContaining({ baslik: "Yeni görev" })]);
    expect(bolum(body, "izin_talepleri")).toEqual([]);
    expect(bolum(body, "verinizi_goruntuleyenler")).toEqual([expect.objectContaining({ goruntuleyen: ali, gerekce: "ekip" })]);

    // Teknik sütunlar yok: sertifika parmak izi, bildirim tekilleştirme anahtarı.
    expect(bolum(body, "cihazlar")[0]).not.toHaveProperty("sertifika_parmakizi");
    expect(bolum(body, "bildirimler")[0]).not.toHaveProperty("anahtar");
    // Ali'nin hiçbir verisi yok (Ayşe'nin onayladığı izin, Ayşe'nin görüntülediği kayıt dahil).
    const metin = JSON.stringify(body);
    expect(metin).not.toContain("Ali'nin");
    expect(metin).not.toContain("merak");
    expect(metin).not.toContain("ali-pc");

    const { rows } = await pool.query(`SELECT yapan, islem, hedef, ayrinti FROM audit_log WHERE islem = 'KISISEL_VERI_INDIRME'`);
    expect(rows).toEqual([{ yapan: ayse, islem: "KISISEL_VERI_INDIRME", hedef: `employee:${ayse}`, ayrinti: { satir: expect.any(Number) } }]);
  });

  it("başka kişi kendi dosyasını alır", async () => {
    const { body } = await indir("P-0002");
    expect(body.kisi).toMatchObject({ id: ali });
    expect(bolum(body, "izin_talepleri")).toEqual([expect.objectContaining({ not_metni: "Ali'nin gizli notu", onaylayan: ayse })]);
    expect(bolum(body, "verinizi_goruntuleyenler")).toEqual([expect.objectContaining({ goruntuleyen: ayse, gerekce: "merak" })]);
  });

  it("oturumsuz istek reddedilir", async () => {
    const res = await app.inject({ method: "GET", url: "/api/v1/me/export" });
    expect(res.statusCode).toBe(401);
  });

  it("çalışana bağlanan her sütun ya dışa aktarılır ya da nedeniyle dışarıda bırakılır", async () => {
    // Yabancı anahtarla employees'a bağlanan sütunlar ve adı employee_id olan bütün sütunlar (tablolarda).
    const { rows } = await pool.query<{ sutun: string }>(
      `SELECT DISTINCT c.conrelid::regclass::text || '.' || a.attname AS sutun
         FROM pg_constraint c JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
        WHERE c.contype = 'f' AND c.confrelid = 'employees'::regclass AND c.conparentid = 0
       UNION
       SELECT col.table_name || '.' || col.column_name
         FROM information_schema.columns col JOIN information_schema.tables t USING (table_schema, table_name)
        WHERE col.table_schema = 'public' AND t.table_type = 'BASE TABLE' AND col.column_name = 'employee_id'
          AND col.table_name NOT LIKE 'agent\\_events\\_%'`,
    );
    const siniflanan = new Set([...SECTIONS.flatMap((s) => (s.konu ? [s.konu] : [])), ...Object.keys(NOT_EXPORTED)]);
    const eksik = rows.map((r) => r.sutun).filter((s) => !siniflanan.has(s));
    expect(eksik, "src/personal-data.ts'te SECTIONS ya da NOT_EXPORTED'a ekleyin").toEqual([]);
    // Sınıflanmış her sütun gerçekten var (tablo/sütun adı değişirse yakalansın).
    const { rows: hepsi } = await pool.query<{ sutun: string }>(
      `SELECT table_name || '.' || column_name AS sutun FROM information_schema.columns WHERE table_schema = 'public'`,
    );
    const varOlan = new Set(hepsi.map((r) => r.sutun));
    expect([...siniflanan].filter((s) => !varOlan.has(s))).toEqual([]);
  });
});
