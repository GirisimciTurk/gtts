/**
 * Hata kaydı (POST /agent/errors, POST /me/errors, sunucunun kendi 5xx hataları, /admin/errors), gerçek
 * PostgreSQL'e karşı. TEST_DATABASE_URL yoksa atlanır.
 */
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AdminErrorDetailResponse, AdminErrorsResponse } from "@gtts/api";
import { buildApp } from "../src/app.js";
import { CompanyPool, createDb } from "../src/db/client.js";
import { migrate } from "../src/db/migrate.js";
import { DAILY_DISTINCT_LIMIT, fingerprint, purgeOldErrors, ServerErrorSink } from "../src/error-log.js";
import { createTestAuth, registerDevice, type RegisteredDevice, type TestAuth } from "./helpers/auth.js";

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)("hata kaydı", () => {
  let pool: pg.Pool;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let auth: TestAuth;
  let sink: ServerErrorSink;
  let laptop: RegisteredDevice;
  const ayse = randomUUID();
  const yonetici = randomUUID();

  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: url });
    await admin.connect();
    await admin.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await admin.end();
    await migrate(url!, () => {});
    pool = new CompanyPool({ connectionString: url });
    await pool.query(
      `INSERT INTO employees (id, crm_personel_id, ad_soyad) VALUES ($1, 'P-0001', 'Ayşe Yılmaz'), ($2, 'P-0009', 'Sistem Yöneticisi')`,
      [ayse, yonetici],
    );
    auth = await createTestAuth();
    const db = createDb(pool);
    sink = new ServerErrorSink(db);
    app = await buildApp(db, { logger: false }, { userAuth: auth.userAuth, agentAuth: auth.agentAuth, errorSink: sink });
    // Sunucunun beklenmeyen hatası: istek bağlamıyla kaydedilmeli.
    app.get("/api/v1/deneme/patla", async () => {
      throw new Error("bağlantı 42 kez koptu");
    });
    laptop = await registerDevice(app, auth, "P-0001", { cihaz_adi: "dizustu", platform: "windows" });
  });

  afterAll(async () => {
    await app?.close();
    await pool?.end();
  });

  const kullanici = async (crm: string, roller: string[] = []) => ({ authorization: `Bearer ${await auth.userToken(crm, { roller })}` });
  const yoneticiBasligi = () => kullanici("P-0009", ["SISTEM_YONETICISI"]);
  const liste = async (q = "") => {
    const res = await app.inject({ method: "GET", url: `/api/v1/admin/errors${q}`, headers: await yoneticiBasligi() });
    expect(res.statusCode).toBe(200);
    return res.json() as AdminErrorsResponse;
  };
  const simdi = () => new Date().toISOString();
  const ajanHatasi = (mesaj: string, extra: Record<string, unknown> = {}) => ({
    kaynak: "AJAN",
    duzey: "UYARI",
    bilesen: "gtts_agent::sender",
    mesaj,
    zaman: simdi(),
    ...extra,
  });

  it("masaüstü hataları aynı gün aynı cihazda tek satırda sayılır", async () => {
    const gonder = (hatalar: unknown[]) =>
      app.inject({
        method: "POST",
        url: "/api/v1/agent/errors",
        headers: laptop.headers,
        payload: { hatalar, surum: "0.1.200", isletim_sistemi: "Windows 11 Pro 24H2 (26100)" },
      });
    const ilk = await gonder([
      ajanHatasi("gönderim başarısız", { adet: 3, ayrinti: { error: "bağlantı reddedildi" } }),
      { kaynak: "PENCERE", duzey: "HATA", bilesen: "plan", mesaj: "TypeError: x is undefined", zaman: simdi(), ayrinti: { yigin: "at plan.html:12" } },
    ]);
    expect(ilk.statusCode).toBe(200);
    expect(ilk.json()).toEqual({ kabul: 2, atlanan: 0 });
    expect((await gonder([ajanHatasi("gönderim başarısız", { adet: 2, ayrinti: { error: "zaman aşımı" } })])).statusCode).toBe(200);

    const { rows } = await pool.query(`SELECT kaynak, adet, ayrinti, surum, platform, employee_id, device_id FROM error_reports WHERE kaynak = 'AJAN'`);
    expect(rows).toEqual([
      {
        kaynak: "AJAN", adet: 5, ayrinti: { error: "zaman aşımı" }, surum: "0.1.200", platform: "Windows 11 Pro 24H2 (26100)",
        employee_id: ayse, device_id: laptop.deviceId,
      },
    ]);
    // Geçersiz kaynak (masaüstü SUNUCU yazamaz) ve boş liste reddedilir.
    expect((await gonder([ajanHatasi("x", { kaynak: "SUNUCU" })])).statusCode).toBe(400);
    expect((await gonder([])).statusCode).toBe(400);
  });

  it("sayılar ve kimlikler farklı olsa da aynı hata tek grup", () => {
    const a = fingerprint("AJAN", "HATA", "m", "kuyruk 12 olay, cihaz 3fa85f64-5717-4562-b3fc-2c963f66afa6");
    const b = fingerprint("AJAN", "HATA", "m", "kuyruk 900 olay, cihaz 6a1b0c3e-0000-4000-8000-000000000001");
    expect(a).toBe(b);
    expect(a).not.toBe(fingerprint("AJAN", "UYARI", "m", "kuyruk 12 olay, cihaz x"));
    expect(a).toMatch(/^[0-9a-f]{16}$/);
  });

  it("panelin tarayıcı hataları kişiye bağlı kaydedilir", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/me/errors",
      headers: { ...(await kullanici("P-0001")), "user-agent": "Firefox/140" },
      payload: { hatalar: [{ duzey: "HATA", bilesen: "Bugünüm", mesaj: "Cannot read properties of null", zaman: simdi(), ayrinti: { yigin: "at me.tsx:40" } }] },
    });
    expect(res.statusCode).toBe(200);
    const { rows } = await pool.query(`SELECT kaynak, employee_id, device_id, platform FROM error_reports WHERE kaynak = 'PANEL'`);
    expect(rows).toEqual([{ kaynak: "PANEL", employee_id: ayse, device_id: null, platform: "Firefox/140" }]);
  });

  it("sunucunun beklenmeyen hatası rota ve yığın iziyle kaydedilir", async () => {
    const res = await app.inject({ method: "GET", url: "/api/v1/deneme/patla" });
    expect(res.statusCode).toBe(500);
    expect(res.json()).toEqual({ hata: "Sunucu hatası" });
    await sink.flush();
    const { rows } = await pool.query(`SELECT kaynak, duzey, bilesen, mesaj, ayrinti FROM error_reports WHERE kaynak = 'SUNUCU'`);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kaynak: "SUNUCU", duzey: "HATA", bilesen: "GET /api/v1/deneme/patla", mesaj: "bağlantı 42 kez koptu" });
    expect(rows[0].ayrinti.durum).toBe(500);
    expect(rows[0].ayrinti.yigin).toContain("bağlantı 42 kez koptu");
  });

  it("yönetici grupları görür, ayrıntıya iner, çözüldü işaretler; yeniden çıkan açılır", async () => {
    const yetkisiz = await app.inject({ method: "GET", url: "/api/v1/admin/errors", headers: await kullanici("P-0001") });
    expect(yetkisiz.statusCode).toBe(403);

    const l = await liste();
    expect(l.gruplar.map((g) => g.kaynak).sort()).toEqual(["AJAN", "PANEL", "PENCERE", "SUNUCU"]);
    // Ağırlık sırası: HATA'lar UYARI'dan önce.
    expect(l.gruplar.at(-1)).toMatchObject({ kaynak: "AJAN", duzey: "UYARI", adet: 5, cihaz_sayisi: 1, kisi_sayisi: 1, surumler: ["0.1.200"] });
    expect(l.acik_grup).toBe(4);
    expect(l.son_24_saat).toBe(5 + 1 + 1 + 1);
    expect((await liste("?kaynak=PANEL")).gruplar).toHaveLength(1);

    const ajan = l.gruplar.find((g) => g.kaynak === "AJAN")!;
    const d = await app.inject({ method: "GET", url: `/api/v1/admin/errors/${ajan.parmak_izi}`, headers: await yoneticiBasligi() });
    expect(d.statusCode).toBe(200);
    const detay = d.json() as AdminErrorDetailResponse;
    expect(detay.kayitlar).toHaveLength(1);
    expect(detay.kayitlar[0]).toMatchObject({
      adet: 5,
      ayrinti: { error: "zaman aşımı" },
      cihaz: { id: laptop.deviceId, cihaz_adi: "dizustu", platform: "windows" },
      kisi: { employee_id: ayse, crm_personel_id: "P-0001", ad_soyad: "Ayşe Yılmaz" },
    });

    const coz = await app.inject({
      method: "POST",
      url: `/api/v1/admin/errors/${ajan.parmak_izi}/resolve`,
      headers: await yoneticiBasligi(),
      payload: { not: "0.1.201'de düzeldi" },
    });
    expect(coz.statusCode).toBe(204);
    expect((await liste()).gruplar.map((g) => g.parmak_izi)).not.toContain(ajan.parmak_izi);
    const tumu = await liste("?durum=TUMU");
    expect(tumu.gruplar.find((g) => g.parmak_izi === ajan.parmak_izi)?.cozuldu).toMatchObject({ cozen: "Sistem Yöneticisi", not: "0.1.201'de düzeldi" });
    expect(tumu.acik_grup).toBe(3);

    // Aynı hata yeniden gelirse grup açılır.
    await new Promise((r) => setTimeout(r, 20));
    await app.inject({ method: "POST", url: "/api/v1/agent/errors", headers: laptop.headers, payload: { hatalar: [ajanHatasi("gönderim başarısız")] } });
    const yeniden = (await liste()).gruplar.find((g) => g.parmak_izi === ajan.parmak_izi);
    expect(yeniden).toMatchObject({ cozuldu: null, yeniden_cikti: true });

    const saglik = await app.inject({ method: "GET", url: "/api/v1/admin/health", headers: await yoneticiBasligi() });
    expect(saglik.json().hatalar).toEqual({ son_24_saat: 9, acik_grup: 4, cokme_24_saat: 0 });
  });

  it("kaynak başına günlük ayrı hata sınırı; tekrarlar sınırı doldurmaz", async () => {
    const gun = new Date().toISOString().slice(0, 10);
    await pool.query(
      `INSERT INTO error_reports (parmak_izi, kaynak, duzey, bilesen, mesaj, kaynak_anahtari, device_id, employee_id, gun, ilk_zaman, son_zaman)
       SELECT lpad(to_hex(g), 16, '0'), 'TEPSI', 'UYARI', 'dolgu', 'dolgu ' || g, $1, $2, $3, $4::date, now(), now()
       FROM generate_series(1, $5) g`,
      [`device:${laptop.deviceId}`, laptop.deviceId, ayse, gun, DAILY_DISTINCT_LIMIT],
    );
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/agent/errors",
      headers: laptop.headers,
      payload: { hatalar: [ajanHatasi("yepyeni bir hata"), ajanHatasi("gönderim başarısız")] },
    });
    expect(res.json()).toEqual({ kabul: 1, atlanan: 1 });
  });

  it("90 günden eski kayıtlar silinir", async () => {
    await pool.query(`UPDATE error_reports SET gun = gun - 91 WHERE kaynak = 'TEPSI'`);
    expect(await purgeOldErrors(createDb(pool))).toBe(DAILY_DISTINCT_LIMIT);
    const { rows } = await pool.query(`SELECT count(*)::int AS n FROM error_reports WHERE kaynak = 'TEPSI'`);
    expect(rows[0].n).toBe(0);
  });
});
