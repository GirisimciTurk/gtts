/**
 * İzin talep, onay, iptal ve İK bakiye düzeltmesi. TEST_DATABASE_URL tanımlı değilse atlanır; veritabanı sıfırlanır.
 * İzin türleri göçün varsayılanlarıdır: 1 yıllık (gün, bakiyeden düşer), 2 yarım gün, 3 saatlik, 6 sağlık raporu.
 */
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { CompanyPool, createDb } from "../src/db/client.js";
import { migrate } from "../src/db/migrate.js";
import { createTestAuth, registerDevice, type RegisteredDevice, type TestAuth } from "./helpers/auth.js";

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)("izin talepleri", () => {
  let pool: pg.Pool;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let auth: TestAuth;
  const kisiler = ["ali", "ayse", "lider", "mudur", "ik"] as const;
  const id = Object.fromEntries(kisiler.map((k) => [k, randomUUID()])) as Record<(typeof kisiler)[number], string>;
  const birim = { dept: randomUUID(), a: randomUUID() };
  const IK = { roller: ["IK"] };

  const call = async (kim: string, method: "GET" | "POST", path: string, payload?: object, claims?: object) =>
    app.inject({ method, url: `/api/v1${path}`, headers: { authorization: `Bearer ${await auth.userToken(kim, claims as Record<string, unknown>)}` }, payload });
  const talep = (kim: string, body: object) => call(kim, "POST", "/leave-requests", { id: randomUUID(), ...body });
  const bakiye = async (kim: string, kimin: string, claims?: object) => (await call(kim, "GET", `/leave-balances/${kimin}`, undefined, claims)).json().bakiye_gun;

  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: url });
    await admin.connect();
    await admin.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await admin.end();
    await migrate(url!, () => {});
    pool = new CompanyPool({ connectionString: url });
    for (const k of kisiler) {
      await pool.query(`INSERT INTO employees (id, crm_personel_id, ad_soyad, mesai_baslangic, mesai_bitis) VALUES ($1, $2, $2, '09:00', '18:00')`, [id[k], k]);
    }
    await pool.query(`INSERT INTO org_units (id, ad, tur, ust_birim_id, yonetici_id) VALUES ($1, 'Yazılım', 'DEPARTMAN', NULL, $3), ($2, 'Ekip A', 'EKIP', $1, $4)`, [
      birim.dept, birim.a, id.mudur, id.lider,
    ]);
    for (const [e, u] of [[id.ali, birim.a], [id.ayse, birim.a], [id.lider, birim.a], [id.mudur, birim.dept]] as const) {
      await pool.query(`INSERT INTO unit_memberships (employee_id, unit_id, baslangic) VALUES ($1, $2, '2026-01-01')`, [e, u]);
    }
    await pool.query(`INSERT INTO leave_balances (employee_id, hareket, gun, gerekce) VALUES ($1, 'HAK_EDIS', 14, 'test')`, [id.ali]);
    await pool.query(`INSERT INTO holidays (id, tarih, ad, ulke, kapsam, tur) VALUES ($1, '2027-03-08', 'Test tatili', 'TR', 'TAM', 'RESMI')`, [randomUUID()]);
    auth = await createTestAuth();
    app = await buildApp(createDb(pool), { logger: false }, { userAuth: auth.userAuth, agentAuth: auth.agentAuth });
  });

  afterAll(async () => {
    await app?.close();
    await pool?.end();
  });

  let yillik: string;

  it("izin türleri varsayılanlarla gelir", async () => {
    const turler = (await call("ali", "GET", "/leave-types")).json().turler;
    expect(turler.map((t: { ad: string }) => t.ad)).toContain("Sağlık raporu");
    expect(turler).toHaveLength(6);
  });

  it("yıllık izin: hafta tatili ve resmi tatil düşülmez; kapsam, çakışma ve gerekçe denetlenir", async () => {
    // Cuma 5 Mart – Pazartesi 8 Mart (tatil): yalnızca Cuma düşer.
    const body = { id: randomUUID(), leave_type_id: 1, aralik: { kapsam: "GUN", ilk_gun: "2027-03-05", son_gun: "2027-03-08" }, not_metni: "Tatil" };
    const res = await call("ali", "POST", "/leave-requests", body);
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ durum: "BEKLIYOR", tur: "Yıllık ücretli izin", dusulen_gun: 1, bakiye_sonrasi_gun: 13, iptal_edebilir: true });
    yillik = body.id;
    expect((await call("ali", "POST", "/leave-requests", body)).statusCode).toBe(200);
    expect((await talep("ali", { leave_type_id: 1, aralik: { kapsam: "GUN", ilk_gun: "2027-03-08", son_gun: "2027-03-09" } })).statusCode).toBe(409);
    expect((await talep("ali", { leave_type_id: 1, aralik: { kapsam: "YARIM_GUN", tarih: "2027-03-10", yarim: "SABAH" } })).statusCode).toBe(400);
    expect((await talep("ali", { leave_type_id: 1, aralik: { kapsam: "GUN", ilk_gun: "2027-03-06", son_gun: "2027-03-07" } })).statusCode).toBe(400); // hafta sonu
    expect((await talep("ali", { leave_type_id: 1, aralik: { kapsam: "GUN", ilk_gun: "2026-10-05", son_gun: "2026-10-05" } })).statusCode).toBe(400); // geçmiş, gerekçesiz
  });

  it("yarım gün: sabah mesai başından öğle sonuna, 0,5 gün", async () => {
    const res = await talep("ayse", { leave_type_id: 2, aralik: { kapsam: "YARIM_GUN", tarih: "2027-03-03", yarim: "SABAH" } });
    expect(res.json()).toMatchObject({ dusulen_gun: 0.5, baslangic: "2027-03-03T06:00:00.000Z", bitis: "2027-03-03T10:00:00.000Z" });
    const ogleden = await talep("ayse", { leave_type_id: 2, aralik: { kapsam: "YARIM_GUN", tarih: "2027-03-04", yarim: "OGLEDEN_SONRA" } });
    expect(ogleden.json()).toMatchObject({ baslangic: "2027-03-04T10:00:00.000Z", bitis: "2027-03-04T15:00:00.000Z" });
  });

  it("kuyruk doğrudan yöneticide; onay bakiyeden düşer; ekip arkadaşı yalnızca izinli görür", async () => {
    const kuyruk = (await call("lider", "GET", "/leave-requests?bekleyen=true")).json().izinler;
    expect(kuyruk.map((i: { id: string }) => i.id)).toContain(yillik);
    expect((await call("mudur", "GET", "/leave-requests?bekleyen=true")).json().izinler).toEqual([]);
    expect((await call("ali", "POST", `/leave-requests/${yillik}/decision`, { karar: "ONAYLA" })).statusCode).toBe(403);
    expect((await call("lider", "POST", `/leave-requests/${yillik}/decision`, { karar: "ONAYLA" })).statusCode).toBe(200);
    expect(await bakiye("ali", id.ali)).toBe(13);
    expect(await bakiye("ik", id.ali, IK)).toBe(13);
    expect((await call("ayse", "GET", `/leave-balances/${id.ali}`)).statusCode).toBe(403);
    const ayse = (await call("ayse", "GET", "/leave-requests?from=2027-03-01&to=2027-03-10")).json().izinler.find((i: { id: string }) => i.id === yillik);
    expect(ayse).toMatchObject({ tur: null, durum: null, dusulen_gun: null, not_metni: null, etkin: true, karar_verebilir: false, iptal_edebilir: false });
  });

  it("rapor İK'ya gider: yönetici türünü görmez ve karar veremez", async () => {
    const res = await talep("ali", { leave_type_id: 6, aralik: { kapsam: "GUN", ilk_gun: "2026-11-02", son_gun: "2026-11-03" } });
    expect(res.statusCode).toBe(201);
    const rapor = res.json().id;
    expect((await call("lider", "GET", "/leave-requests?bekleyen=true")).json().izinler.map((i: { id: string }) => i.id)).not.toContain(rapor);
    const lider = (await call("lider", "GET", "/leave-requests?from=2026-11-01&to=2026-11-05")).json().izinler.find((i: { id: string }) => i.id === rapor);
    expect(lider).toMatchObject({ tur: null, durum: "BEKLIYOR", etkin: true, karar_verebilir: false });
    expect((await call("lider", "POST", `/leave-requests/${rapor}/decision`, { karar: "ONAYLA" })).statusCode).toBe(403);
    expect((await call("ik", "GET", "/leave-requests?bekleyen=true", undefined, IK)).json().izinler.map((i: { id: string }) => i.id)).toContain(rapor);
    expect((await call("ik", "POST", `/leave-requests/${rapor}/decision`, { karar: "ONAYLA" }, IK)).statusCode).toBe(200);
  });

  it("iptal: başlamamış onaylı izni çalışan iptal eder, gün bakiyeye döner; başlamışı yalnızca İK", async () => {
    expect((await call("ali", "POST", `/leave-requests/${yillik}/cancel`, {})).statusCode).toBe(204);
    expect(await bakiye("ali", id.ali)).toBe(14);
    expect((await call("ali", "POST", `/leave-requests/${yillik}/cancel`, {})).statusCode).toBe(409);

    const dun = new Date(Date.now() - 86_400_000);
    const bas = new Date(Date.UTC(dun.getUTCFullYear(), dun.getUTCMonth(), dun.getUTCDate(), 7));
    const saatlik = (
      await talep("ali", { leave_type_id: 3, aralik: { kapsam: "SAAT", baslangic: bas.toISOString(), bitis: new Date(bas.getTime() + 2 * 3600_000).toISOString() }, not_metni: "Doktor" })
    ).json().id;
    expect((await call("lider", "POST", `/leave-requests/${saatlik}/decision`, { karar: "ONAYLA" })).statusCode).toBe(200);
    expect((await call("lider", "POST", `/leave-requests/${saatlik}/cancel`, {})).statusCode).toBe(403);
    expect((await call("ali", "POST", `/leave-requests/${saatlik}/cancel`, {})).statusCode).toBe(403);
    expect((await call("ik", "POST", `/leave-requests/${saatlik}/cancel`, { gerekce: "Hatalı giriş" }, IK)).statusCode).toBe(204);
    const { rows } = await pool.query(`SELECT islem FROM audit_log WHERE hedef = $1 ORDER BY id`, [`leave_request:${saatlik}`]);
    expect(rows.map((r) => r.islem)).toEqual(["IZIN_TALEP", "IZIN_ONAY", "IZIN_IPTAL"]);
  });

  it("bakiyeyi yalnızca İK gerekçeyle düzeltir, kendisininkini düzeltemez", async () => {
    const res = await call("ik", "POST", `/leave-balances/${id.ali}/adjust`, { gun: 2.5, gerekce: "Devir" }, IK);
    expect(res.statusCode).toBe(200);
    expect(res.json().bakiye_gun).toBe(16.5);
    expect((await call("lider", "POST", `/leave-balances/${id.ali}/adjust`, { gun: 1, gerekce: "x" })).statusCode).toBe(403);
    expect((await call("ik", "POST", `/leave-balances/${id.ik}/adjust`, { gun: 1, gerekce: "x" }, IK)).statusCode).toBe(403);
    expect((await call("ik", "POST", `/leave-balances/${id.ali}/adjust`, { gun: 0.3, gerekce: "x" }, IK)).statusCode).toBe(400);
    const { rows } = await pool.query(`SELECT count(*)::int AS n FROM audit_log WHERE islem = 'IZIN_BAKIYE_DUZELTME'`);
    expect(rows[0].n).toBe(1);
  });

  it("çakışma denetimi kişi başına kilitle yazmayla aynı işlemde: araya giren talep görülür", async () => {
    const kilit = `izin-talebi:${id.ayse}`;
    const c = await pool.connect();
    try {
      await c.query(`SELECT pg_advisory_lock(hashtext($1))`, [kilit]);
      const istek = talep("ayse", { leave_type_id: 1, aralik: { kapsam: "GUN", ilk_gun: "2027-06-08", son_gun: "2027-06-08" } });
      // İstek kilitte beklerken aynı güne başka bir talep yazılır (eşzamanlı ikinci istek).
      for (let i = 0; ; i++) {
        const { rows } = await pool.query(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND wait_event = 'advisory'`);
        if (rows[0].n > 0) break;
        if (i > 200) throw new Error("istek kilitte beklemedi");
        await new Promise((r) => setTimeout(r, 25));
      }
      await c.query(
        `INSERT INTO leave_requests (id, employee_id, leave_type_id, baslangic, bitis, dusulen_gun, durum, talep_eden)
         VALUES ($1, $2, 1, '2027-06-08T06:00:00Z', '2027-06-08T15:00:00Z', 1, 'BEKLIYOR', $2)`,
        [randomUUID(), id.ayse],
      );
      await c.query(`SELECT pg_advisory_unlock(hashtext($1))`, [kilit]);
      const res = await istek;
      expect(res.statusCode).toBe(409);
      expect(res.json().hata).toBe("Bu aralıkla çakışan bir izin talebi var");
    } finally {
      c.release();
    }
  });

  describe("ajan (tepsi) üzerinden", () => {
    let cihaz: RegisteredDevice;
    const ajan = (method: "GET" | "POST", path: string, payload?: object) =>
      app.inject({ method, url: `/api/v1${path}`, headers: cihaz.headers, payload });

    it("türler, kendi talepleri ve bakiye; talep açar ve geri çeker", async () => {
      cihaz = await registerDevice(app, auth, "ali");
      const ilk = (await ajan("GET", "/agent/leave")).json();
      expect(ilk.turler).toHaveLength(6);
      expect(ilk.izinler.every((i: { calisan: { crm_personel_id: string } }) => i.calisan.crm_personel_id === "ali")).toBe(true);
      const talepId = randomUUID();
      const res = await ajan("POST", "/agent/leave", { id: talepId, leave_type_id: 1, aralik: { kapsam: "GUN", ilk_gun: "2027-04-05", son_gun: "2027-04-06" } });
      expect(res.statusCode).toBe(201);
      const body = res.json();
      expect(body.izinler.find((i: { id: string }) => i.id === talepId)).toMatchObject({ tur: "Yıllık ücretli izin", durum: "BEKLIYOR", dusulen_gun: 2, iptal_edebilir: true });
      expect(body.bakiye_sonrasi_gun).toBe(body.bakiye_gun - 2);
      const geri = await ajan("POST", `/agent/leave/${talepId}/cancel`, {});
      expect(geri.statusCode).toBe(200);
      expect(geri.json().izinler.find((i: { id: string }) => i.id === talepId).durum).toBe("IPTAL");
    });

    it("başkasının talebi ajan üzerinden iptal edilemez", async () => {
      const ayse = (await talep("ayse", { leave_type_id: 1, aralik: { kapsam: "GUN", ilk_gun: "2027-05-03", son_gun: "2027-05-03" } })).json().id;
      expect((await ajan("POST", `/agent/leave/${ayse}/cancel`, {})).statusCode).toBe(404);
    });
  });
});
