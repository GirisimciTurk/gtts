/**
 * Onay yönlendirmesi ve saha bildirimi kararı. TEST_DATABASE_URL tanımlı değilse atlanır; veritabanı sıfırlanır.
 */
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { CompanyPool, createDb, type Db } from "../src/db/client.js";
import { migrate } from "../src/db/migrate.js";
import { resolveApprover } from "../src/approvals/approver.js";
import { recomputeDay } from "../src/compute/recompute.js";
import { businessDayOf, businessDayWindow } from "../src/compute/tz.js";
import { createTestAuth, type TestAuth } from "./helpers/auth.js";

const url = process.env.TEST_DATABASE_URL;
const GUN = "2026-11-25";

describe.skipIf(!url)("onay yönlendirmesi ve saha kararı", () => {
  let pool: pg.Pool;
  let db: Db;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let auth: TestAuth;
  const kisiler = ["ali", "ayse", "lider", "can", "mudur", "gm", "vekil"] as const;
  const id = Object.fromEntries(kisiler.map((k) => [k, randomUUID()])) as Record<(typeof kisiler)[number], string>;
  const birim = { sirket: randomUUID(), dept: randomUUID(), a: randomUUID(), b: randomUUID() };
  const saha = randomUUID();

  const call = async (kim: string, method: "GET" | "POST", path: string, payload?: object) =>
    app.inject({ method, url: `/api/v1${path}`, headers: { authorization: `Bearer ${await auth.userToken(kim)}` }, payload });

  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: url });
    await admin.connect();
    await admin.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await admin.end();
    await migrate(url!, () => {});
    pool = new CompanyPool({ connectionString: url });
    db = createDb(pool);
    for (const k of kisiler) {
      await pool.query(`INSERT INTO employees (id, crm_personel_id, ad_soyad, mesai_baslangic, mesai_bitis) VALUES ($1, $2, $3, '09:00', '18:00')`, [id[k], k, k]);
    }
    await pool.query(
      `INSERT INTO org_units (id, ad, tur, ust_birim_id, yonetici_id) VALUES
         ($1, 'Şirket', 'SIRKET', NULL, $5), ($2, 'Yazılım', 'DEPARTMAN', $1, $6), ($3, 'Ekip A', 'EKIP', $2, $7), ($4, 'Ekip B', 'EKIP', $2, NULL)`,
      [birim.sirket, birim.dept, birim.a, birim.b, id.gm, id.mudur, id.lider],
    );
    const uyelik: [string, string][] = [
      [id.ali, birim.a], [id.ayse, birim.a], [id.lider, birim.a], [id.can, birim.b], [id.vekil, birim.b], [id.mudur, birim.dept], [id.gm, birim.sirket],
    ];
    for (const [e, u] of uyelik) await pool.query(`INSERT INTO unit_memberships (employee_id, unit_id, baslangic) VALUES ($1, $2, '2026-01-01')`, [e, u]);
        await pool.query(
      `INSERT INTO field_days (id, employee_id, planlanan, crm_musteri_id, not_metni, durum) VALUES ($1, $2, '[2026-11-25T06:00Z,2026-11-25T15:00Z)', 'M-1', 'Kurulum', 'BEKLIYOR')`,
      [saha, id.ali],
    );
    auth = await createTestAuth();
    app = await buildApp(db, { logger: false }, { userAuth: auth.userAuth });
  });

  afterAll(async () => {
    await app?.close();
    await pool?.end();
  });

  describe("yönlendirme", () => {
    it("doğrudan yönetici; yönetici kendi talebinde üst birim; yöneticisiz ekipte üst birim", async () => {
      expect(await resolveApprover(db, id.ali, GUN)).toBe(id.lider);
      expect(await resolveApprover(db, id.lider, GUN)).toBe(id.mudur);
      expect(await resolveApprover(db, id.can, GUN)).toBe(id.mudur);
      expect(await resolveApprover(db, id.mudur, GUN)).toBe(id.gm);
      expect(await resolveApprover(db, id.gm, GUN)).toBeNull();
    });

    it("yönetici izinliyse ve vekili yoksa üst kademe; vekalet varsa vekil", async () => {
      const izin = randomUUID();
      await pool.query(
        `INSERT INTO leave_requests (id, employee_id, leave_type_id, baslangic, bitis, durum, talep_eden) VALUES ($1, $2, 1, now() - interval '1 day', now() + interval '1 day', 'ONAYLANDI', $2)`,
        [izin, id.lider],
      );
      expect(await resolveApprover(db, id.ali, GUN)).toBe(id.mudur);
      const vekalet = randomUUID();
      await pool.query(
        `INSERT INTO delegations (id, veren_id, vekil_id, baslangic, bitis) VALUES ($1, $2, $3, now() - interval '1 hour', now() + interval '1 day')`,
        [vekalet, id.lider, id.vekil],
      );
      expect(await resolveApprover(db, id.ali, GUN)).toBe(id.vekil);
      await pool.query(`UPDATE delegations SET iptal_zamani = now() WHERE id = $1`, [vekalet]);
      await pool.query(`DELETE FROM leave_requests WHERE id = $1`, [izin]);
      expect(await resolveApprover(db, id.ali, GUN)).toBe(id.lider);
    });
  });

  describe("saha bildirimi", () => {
    it("onay kuyruğunda doğrudan yöneticiye düşer; üst yönetici kuyrukta görmez ama karar verebilir", async () => {
      const lider = (await call("lider", "GET", "/field-days?bekleyen=true")).json();
      expect(lider.saha_gunleri).toHaveLength(1);
      expect(lider.saha_gunleri[0]).toMatchObject({ id: saha, durum: "BEKLIYOR", not_metni: "Kurulum", karar_verebilir: true, calisan: { crm_personel_id: "ali" } });
      expect((await call("mudur", "GET", "/field-days?bekleyen=true")).json().saha_gunleri).toEqual([]);
      const liste = (await call("mudur", "GET", `/field-days?from=${GUN}&to=${GUN}`)).json();
      expect(liste.saha_gunleri[0].karar_verebilir).toBe(true);
    });

    it("bekleyen bildirim ekip arkadaşına görünmez; kendi ve başka ekipten karar verilemez", async () => {
      expect((await call("ayse", "GET", `/field-days?from=${GUN}&to=${GUN}`)).json().saha_gunleri).toEqual([]);
      const kendi = (await call("ali", "GET", `/field-days?from=${GUN}&to=${GUN}`)).json().saha_gunleri;
      expect(kendi).toHaveLength(1);
      expect(kendi[0].karar_verebilir).toBe(false);
      expect((await call("ali", "POST", `/field-days/${saha}/decision`, { karar: "ONAYLA" })).statusCode).toBe(403);
      expect((await call("can", "POST", `/field-days/${saha}/decision`, { karar: "ONAYLA" })).statusCode).toBe(403);
      expect((await call("lider", "POST", `/field-days/${randomUUID()}/decision`, { karar: "ONAYLA" })).statusCode).toBe(404);
    });

    it("ret gerekçe ister; onay günü takvime işler, denetime yazar, ikinci karar 409", async () => {
      expect((await call("lider", "POST", `/field-days/${saha}/decision`, { karar: "REDDET" })).statusCode).toBe(400);
      const res = await call("lider", "POST", `/field-days/${saha}/decision`, { karar: "ONAYLA", gerekce: "Tamam" });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ id: saha, durum: "ONAYLANDI", onaylayan: id.lider });
      expect((await call("mudur", "POST", `/field-days/${saha}/decision`, { karar: "REDDET", gerekce: "x" })).statusCode).toBe(409);
      const { rows: [f] } = await pool.query(`SELECT durum, karar_gerekcesi FROM field_days WHERE id = $1`, [saha]);
      expect(f).toEqual({ durum: "ONAYLANDI", karar_gerekcesi: "Tamam" });
      const { rows: q } = await pool.query(`SELECT is_gunu::text FROM recompute_queue WHERE employee_id = $1`, [id.ali]);
      expect(q.map((r) => r.is_gunu)).toEqual([GUN]);
      const { rows: a } = await pool.query(`SELECT islem, yapan FROM audit_log WHERE hedef = $1`, [`field_day:${saha}`]);
      expect(a).toEqual([{ islem: "SAHA_ONAY", yapan: id.lider }]);
      // Onaylandıktan sonra ekip arkadaşı yalnızca "sahada" bilgisini görür.
      const ayse = (await call("ayse", "GET", `/field-days?from=${GUN}&to=${GUN}`)).json().saha_gunleri;
      expect(ayse).toEqual([expect.objectContaining({ id: saha, durum: null, crm_musteri_id: null, not_metni: null, karar_verebilir: false })]);
    });
  });

  describe("onaylayanı olmayan talep", () => {
    it("genel müdürün talebi İK'nın kuyruğuna düşer; İK karar verir, kendi talebine veremez", async () => {
      const ik = async (kim: string, method: "GET" | "POST", path: string, payload?: object) =>
        app.inject({ method, url: `/api/v1${path}`, headers: { authorization: `Bearer ${await auth.userToken(kim, { roller: ["IK"] })}` }, payload });
      const gmSaha = randomUUID();
      await pool.query(
        `INSERT INTO field_days (id, employee_id, planlanan, crm_musteri_id, not_metni, durum) VALUES ($1, $2, '[2026-11-26T06:00Z,2026-11-26T15:00Z)', 'M-2', 'Ziyaret', 'BEKLIYOR')`,
        [gmSaha, id.gm],
      );
      const kuyruk = (await ik("ayse", "GET", "/field-days?bekleyen=true")).json().saha_gunleri;
      expect(kuyruk.map((f: { id: string }) => f.id)).toEqual([gmSaha]);
      expect(kuyruk[0].karar_verebilir).toBe(true);
      // İK olmayan biri görmez; genel müdür kendi talebini kuyrukta görmez.
      expect((await call("ayse", "GET", "/field-days?bekleyen=true")).json().saha_gunleri).toEqual([]);
      expect((await ik("gm", "GET", "/field-days?bekleyen=true")).json().saha_gunleri).toEqual([]);
      expect((await ik("gm", "POST", `/field-days/${gmSaha}/decision`, { karar: "ONAYLA" })).statusCode).toBe(403);
      expect((await ik("ayse", "POST", `/field-days/${gmSaha}/decision`, { karar: "ONAYLA" })).statusCode).toBe(200);
    });
  });

  describe("CRM'den saha bildirimi", () => {
    it("çalışan CRM'den bildirim açar; doğrudan yöneticinin kuyruğuna düşer, denetime yazılır", async () => {
      const yeni = randomUUID();
      const body = { islem: "BILDIR", id: yeni, baslangic: "2099-03-02T06:00:00Z", bitis: "2099-03-02T15:00:00Z", crm_musteri_id: "M-7", not_metni: "Bakım" };
      const res = await call("can", "POST", "/field-days", body);
      expect(res.statusCode).toBe(201);
      expect(res.json()).toMatchObject({ id: yeni, durum: "BEKLIYOR", sonradan: false, crm_musteri_id: "M-7" });
      expect((await call("can", "POST", "/field-days", body)).statusCode).toBe(200); // tekrar gönderim
      expect((await call("can", "POST", "/field-days", { ...body, id: randomUUID() })).statusCode).toBe(409);
      expect((await call("can", "POST", "/field-days", { ...body, id: randomUUID(), baslangic: "2026-11-20T06:00:00Z", bitis: "2026-11-20T08:00:00Z", not_metni: undefined })).statusCode).toBe(400);
      const kuyruk = (await call("mudur", "GET", "/field-days?bekleyen=true")).json().saha_gunleri;
      expect(kuyruk.map((f: { id: string }) => f.id)).toContain(yeni);
      const { rows } = await pool.query(`SELECT islem, yapan FROM audit_log WHERE hedef = $1`, [`field_day:${yeni}`]);
      expect(rows).toEqual([{ islem: "SAHA_TALEP", yapan: id.can }]);
    });
  });

  describe("düzeltme talepleri", () => {
    const DUN = "2026-11-24"; // Salı; 09:00 yerel = 06:00Z
    const talep = (kim: string, body: object) => call(kim, "POST", "/corrections", body);
    const karar = (kim: string, cid: string, body: object) => call(kim, "POST", `/corrections/${cid}/decision`, body);
    const aralik = (a: string, b: string) => ({ baslangic: `${DUN}T${a}:00Z`, bitis: `${DUN}T${b}:00Z` });

    it("geçersiz talepler reddedilir", async () => {
      const gelecek = await talep("ali", { tarih: "2099-01-05", degisiklik: { tur: "MESAI", gelis: "2099-01-05T06:00:00Z" }, gerekce: "x" });
      expect(gelecek.statusCode).toBe(400);
      const disarida = await talep("ali", { tarih: DUN, degisiklik: { tur: "SINIFLANDIRMA", aralik: { baslangic: "2026-11-23T06:00:00Z", bitis: "2026-11-23T07:00:00Z" }, kategori: "MOLA" }, gerekce: "x" });
      expect(disarida.statusCode).toBe(400);
      const baskasininGorevi = randomUUID();
      await pool.query(`INSERT INTO tasks (id, atanan_id, olusturan_id, baslik) VALUES ($1, $2, $2, 'Başkasının')`, [baskasininGorevi, id.ayse]);
      expect((await talep("ali", { tarih: DUN, degisiklik: { tur: "GOREV", aralik: aralik("07:00", "08:00"), task_id: baskasininGorevi }, gerekce: "x" })).statusCode).toBe(400);
      expect((await talep("ali", { tarih: DUN, degisiklik: { tur: "MESAI" }, gerekce: "x" })).statusCode).toBe(400);
      expect((await talep("ali", { tarih: DUN, degisiklik: { tur: "MESAI", gelis: `${DUN}T06:00:00Z` }, gerekce: "" })).statusCode).toBe(400);
    });

    it("geliş/çıkış düzeltmesi onaylanınca gün yeniden hesaplanır", async () => {
      const res = await talep("ali", { tarih: DUN, degisiklik: { tur: "MESAI", gelis: `${DUN}T06:00:00Z`, cikis: `${DUN}T14:00:00Z` }, gerekce: "Bilgisayarsız çalıştım" });
      expect(res.statusCode).toBe(201);
      const c = res.json();
      expect(c).toMatchObject({ tarih: DUN, tur: "MESAI", durum: "BEKLIYOR", eski_deger: { gelis: null, cikis: null }, karar_verebilir: false });
      // Kuyruk: doğrudan yönetici görür, ekip arkadaşı görmez.
      expect((await call("lider", "GET", "/corrections?bekleyen=true")).json().duzeltmeler.map((x: { id: string }) => x.id)).toEqual([c.id]);
      expect((await call("ayse", "GET", `/corrections?from=${DUN}&to=${DUN}`)).json().duzeltmeler).toEqual([]);
      expect((await call("ali", "GET", `/corrections?from=${DUN}&to=${DUN}`)).json().duzeltmeler).toHaveLength(1);
      expect((await karar("ali", c.id, { karar: "ONAYLA" })).statusCode).toBe(403);

      expect((await karar("lider", c.id, { karar: "ONAYLA" })).statusCode).toBe(200);
      expect((await karar("lider", c.id, { karar: "ONAYLA" })).statusCode).toBe(409);
      expect(await recomputeDay(db, id.ali, DUN)).toBe(true);
      const { rows: [s] } = await pool.query(`SELECT gelis, cikis, mesai_sn FROM daily_summaries WHERE employee_id = $1 AND is_gunu = $2`, [id.ali, DUN]);
      expect(s).toEqual({ gelis: new Date(`${DUN}T06:00:00Z`), cikis: new Date(`${DUN}T14:00:00Z`), mesai_sn: 8 * 3600 });
      const { rows: a } = await pool.query(`SELECT islem FROM audit_log WHERE hedef = $1 ORDER BY id`, [`correction:${c.id}`]);
      expect(a.map((r) => r.islem)).toEqual(["DUZELTME_TALEP", "DUZELTME_ONAY"]);
    });

    it("sınıflandırma ve görev düzeltmeleri ayrı kayıt olarak eklenir; eski değer zaman çizelgesinden dolar", async () => {
      const t = randomUUID();
      await pool.query(`INSERT INTO tasks (id, atanan_id, olusturan_id, baslik) VALUES ($1, $2, $3, 'Rapor')`, [t, id.ali, id.lider]);
      const sinif = (await talep("ali", { tarih: DUN, degisiklik: { tur: "SINIFLANDIRMA", aralik: aralik("09:00", "09:30"), kategori: "MOLA" }, gerekce: "Öğle" })).json();
      expect(sinif.eski_deger.zaman_cizelgesi).toEqual([expect.objectContaining({ kategori: "ACIKLANMAMIS" })]);
      const gorev = (await talep("ali", { tarih: DUN, degisiklik: { tur: "GOREV", aralik: aralik("07:00", "08:00"), task_id: t }, gerekce: "Raporu yazdım" })).json();
      expect((await karar("lider", sinif.id, { karar: "ONAYLA" })).statusCode).toBe(200);
      expect((await karar("mudur", gorev.id, { karar: "ONAYLA" })).statusCode).toBe(200); // yönetici zinciri de karar verebilir
      await recomputeDay(db, id.ali, DUN);
      const { rows: [s] } = await pool.query(`SELECT mola_sn FROM daily_summaries WHERE employee_id = $1 AND is_gunu = $2`, [id.ali, DUN]);
      expect(s.mola_sn).toBe(30 * 60);
      const { rows: te } = await pool.query(`SELECT kategori, task_id FROM time_entries WHERE employee_id = $1 AND is_gunu = $2 AND task_id IS NOT NULL`, [id.ali, DUN]);
      expect(te).toEqual([{ kategori: "GOREV", task_id: t }]);
    });

    it("saha düzeltmesi onaylı saha günü açar; çakışan talep 409; ret gerekçeli", async () => {
      const saha2 = (await talep("ali", { tarih: DUN, degisiklik: { tur: "SAHA", aralik: aralik("10:00", "12:00"), crm_musteri_id: "M-9" }, gerekce: "Müşterideydim" })).json();
      expect((await karar("lider", saha2.id, { karar: "ONAYLA" })).statusCode).toBe(200);
      const { rows: f } = await pool.query(`SELECT durum, sonradan, crm_musteri_id FROM field_days WHERE employee_id = $1 AND crm_musteri_id = 'M-9'`, [id.ali]);
      expect(f).toEqual([{ durum: "ONAYLANDI", sonradan: true, crm_musteri_id: "M-9" }]);
      expect((await talep("ali", { tarih: DUN, degisiklik: { tur: "SAHA", aralik: aralik("11:00", "12:30") }, gerekce: "x" })).statusCode).toBe(409);
      const ret = (await talep("ali", { tarih: DUN, degisiklik: { tur: "SINIFLANDIRMA", aralik: aralik("13:00", "13:30"), kategori: "DIGER" }, gerekce: "x" })).json();
      expect((await karar("lider", ret.id, { karar: "REDDET" })).statusCode).toBe(400);
      const r = await karar("lider", ret.id, { karar: "REDDET", gerekce: "Kayıtla uyuşmuyor" });
      expect(r.json().durum).toBe("REDDEDILDI");
      const { rows: [k] } = await pool.query(`SELECT karar_gerekcesi FROM corrections WHERE id = $1`, [ret.id]);
      expect(k.karar_gerekcesi).toBe("Kayıtla uyuşmuyor");
    });

    it("Benim günüm düzeltme bağlamını verir: günün talepleri, aralık sınırı, seçilebilen görevler", async () => {
      const res = await call("ali", "GET", `/me/day/${DUN}`);
      expect(res.statusCode).toBe(200);
      const gun = res.json();
      expect(gun.duzeltmeler).toHaveLength(5);
      expect(gun.duzeltmeler.map((c: { durum: string }) => c.durum).sort()).toEqual(["ONAYLANDI", "ONAYLANDI", "ONAYLANDI", "ONAYLANDI", "REDDEDILDI"]);
      expect(gun.duzeltmeler.find((c: { durum: string }) => c.durum === "REDDEDILDI")).toMatchObject({
        tur: "SINIFLANDIRMA", karar_gerekcesi: "Kayıtla uyuşmuyor", yeni_deger: { kategori: "DIGER" },
      });
      expect(gun.duzeltme_baglami).toEqual({
        acik: true,
        gun_baslangic: "2026-11-24T02:00:00.000Z",
        en_gec: "2026-11-25T02:00:00.000Z",
        gorevler: [expect.objectContaining({ baslik: "Rapor", durum: "ACIK" })],
      });
      // Başkasının günü ve talepleri görünmez.
      expect((await call("ayse", "GET", `/me/day/${DUN}`)).json().duzeltmeler).toEqual([]);
    });

    it("kapanmamış günde eski değer Benim günüm'deki canlı çizelgeden dolar", async () => {
      const now = Date.now();
      const tz = "Europe/Istanbul";
      const bugun = businessDayOf(new Date(now), tz);
      const gunBasi = businessDayWindow(bugun, tz).baslangic.getTime();
      const bas = Math.max(gunBasi + 60_000, now - 40 * 60_000);
      if (now - bas < 15 * 60_000) return; // günün ilk dakikaları: canlı çizelge henüz oluşmaz
      const cihaz = randomUUID();
      const olay = (tip: string, t: number) =>
        pool.query(`INSERT INTO agent_events (event_uuid, employee_id, device_id, tip, cihaz_zamani) VALUES ($1, $2, $3, $4, $5)`, [
          randomUUID(), id.can, cihaz, tip, new Date(t),
        ]);
      await olay("LOGON", bas);
      for (let t = bas + 5 * 60_000; t < now - 60_000; t += 5 * 60_000) await olay("HEARTBEAT", t);
      const aralik = { baslangic: new Date(bas).toISOString(), bitis: new Date(now - 60_000).toISOString() };

      const gun = (await call("can", "GET", `/me/day/${bugun}`)).json();
      expect(gun.ozet.kesin).toBe(false);
      expect(gun.zaman_cizelgesi.length).toBeGreaterThan(0);
      expect(gun.duzeltme_baglami.acik).toBe(true);

      const sinif = await talep("can", { tarih: bugun, degisiklik: { tur: "SINIFLANDIRMA", aralik, kategori: "TOPLANTI" }, gerekce: "Toplantıdaydım" });
      expect(sinif.statusCode).toBe(201);
      expect(sinif.json().eski_deger.zaman_cizelgesi.length).toBeGreaterThan(0);
      const mesai = await talep("can", { tarih: bugun, degisiklik: { tur: "MESAI", gelis: aralik.baslangic }, gerekce: "Erken geldim" });
      expect(mesai.json().eski_deger.gelis).toBe(gun.ozet.gelis);
      expect(gun.ozet.gelis).not.toBeNull();
    });
  });
});
