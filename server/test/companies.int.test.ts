/**
 * Several companies in one database: nobody sees or changes another company's rows. Runs with the production role
 * (gtts_app) and with the explicit company rule of the server process, so a forgotten scope shows up as a failure.
 * Skipped without TEST_DATABASE_URL; the database is reset.
 */
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PROCESSING_AGREEMENT_VERSION, type Membership } from "@gtts/api";
import { buildApp } from "../src/app.js";
import { createDb, queryRows, withViewer, type Db } from "../src/db/client.js";
import { HOME_COMPANY, requireExplicitCompany, runInCompany } from "../src/db/company.js";
import { migrate } from "../src/db/migrate.js";
import { runDailyCompute } from "../src/jobs/daily-compute.js";
import { runHealthChecks } from "../src/jobs/system-health.js";
import { ekypSignature } from "../src/routes/ekyp.js";
import { appRolePool } from "./helpers/app-role.js";
import { createTestAuth, registerDevice, type RegisteredDevice, type TestAuth } from "./helpers/auth.js";

const url = process.env.TEST_DATABASE_URL;
const SECRET = "ekyp-paylasilan-anahtar-0123456789abcdef";

describe.skipIf(!url)("companies", () => {
  let owner: pg.Pool;
  let pool: pg.Pool;
  let db: Db;
  let auth: TestAuth;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let acme: Membership;
  let solo: Membership;

  type Method = "GET" | "POST" | "PATCH" | "DELETE" | "PUT";
  const call = async (who: { sirket_id?: string; crm_personel_id: string }, method: Method, path: string, payload?: object, claims: object = {}) =>
    app.inject({
      method, url: `/api/v1${path}`, ...(payload ? { payload } : {}),
      headers: { authorization: `Bearer ${await auth.userToken(who.crm_personel_id, { ...(who.sirket_id ? { sirket: who.sirket_id } : {}), ...claims })}` },
    });
  const service = async (path: string, payload: object) =>
    app.inject({ method: "POST", url: `/api/v1/platform${path}`, payload, headers: { authorization: `Bearer ${await auth.serviceToken()}` } });
  const hook = (path: string, body: object, secret = SECRET) => {
    const payload = JSON.stringify(body);
    const ts = String(Math.floor(Date.now() / 1000));
    return app.inject({
      method: "POST", url: `/api/v1/hooks/ekyp${path}`, payload,
      headers: { "content-type": "application/json", "x-ekyp-timestamp": ts, "x-ekyp-signature": ekypSignature(secret, ts, payload) },
    });
  };
  const home = { crm_personel_id: "P-0001" };
  const homeId = randomUUID();

  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: url });
    await admin.connect();
    await admin.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await admin.end();
    await migrate(url!, () => {});
    owner = new pg.Pool({ connectionString: url });
    const root = randomUUID();
    const unit = randomUUID();
    await owner.query(`INSERT INTO employees (id, crm_personel_id, ad_soyad, eposta) VALUES ($1, 'P-0001', 'İlk Şirket Kurucusu', 'kurucu@ilk.test')`, [homeId]);
    await owner.query(`INSERT INTO org_units (id, crm_birim_id, ad, tur, ust_birim_id, yonetici_id) VALUES ($1, 'B-0001', 'İlk', 'SIRKET', NULL, $3), ($2, 'B-0002', 'Ekip', 'EKIP', $1, $3)`, [root, unit, homeId]);
    await owner.query(`INSERT INTO unit_memberships (employee_id, unit_id, baslangic) VALUES ($1, $2, '2026-01-01')`, [homeId, unit]);
    requireExplicitCompany();
    pool = appRolePool(url!);
    db = createDb(pool);
    auth = await createTestAuth();
    app = await buildApp(db, { logger: false }, { userAuth: auth.userAuth, agentAuth: auth.agentAuth, ekypHookSecret: SECRET });
  }, 60_000);

  afterAll(async () => {
    requireExplicitCompany(false);
    await app?.close();
    await pool?.end();
    await owner?.end();
  });

  it("a connection without a company sees nothing and cannot write", async () => {
    expect(await queryRows(db, sql`SELECT id FROM employees`)).toEqual([]);
    expect(await queryRows(db, sql`SELECT id FROM companies`)).toEqual([]);
    await expect(db.execute(sql`INSERT INTO employees (id, crm_personel_id) VALUES (${randomUUID()}, 'X')`)).rejects.toThrow();
  });

  it("every table with company rows has the restrictive rule; none was forgotten", async () => {
    const { rows } = await owner.query<{ relname: string }>(`
      SELECT c.relname FROM pg_class c
      WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r','p') AND NOT c.relispartition
        AND c.relname NOT IN ('schema_migrations', 'backup_runs', 'companies')
        AND NOT (c.relrowsecurity AND EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid = c.oid AND p.polname = 'sirket' AND NOT p.polpermissive))`);
    expect(rows).toEqual([]);
    // A view runs as its owner, past row security: each one must limit itself to the viewer or the company.
    const views = await owner.query<{ viewname: string }>(`SELECT viewname FROM pg_views WHERE schemaname = 'public' AND definition NOT LIKE '%gtts_%' ORDER BY 1`);
    expect(views.rows).toEqual([]);
    const ik = await owner.query(`SELECT viewname FROM pg_views WHERE schemaname = 'public' AND definition LIKE '%gtts_ik()%'`);
    expect(ik.rows).toEqual([]);
  });

  it("creates a company with its founder as head; limits apply", async () => {
    const r = await service("/companies", { eposta: "Ada@acme.test", ad_soyad: "Ada Kurucu", tur: "SIRKET", ad: "Acme", sozlesme: PROCESSING_AGREEMENT_VERSION });
    expect(r.statusCode, r.body).toBe(201);
    acme = r.json();
    expect(acme).toMatchObject({ sirket_adi: "Acme", tur: "SIRKET", crm_personel_id: "P-0001" });
    const s = await service("/companies", { eposta: "ada@acme.test", ad_soyad: "Ada Kurucu", tur: "KISISEL" });
    solo = s.json();
    expect(s.statusCode).toBe(201);
    expect((await service("/companies", { eposta: "ada@acme.test", ad_soyad: "Ada", tur: "KISISEL" })).statusCode).toBe(409);
    expect((await service("/companies", { eposta: "ada@acme.test", ad_soyad: "Ada", tur: "SIRKET", sozlesme: PROCESSING_AGREEMENT_VERSION })).statusCode).toBe(400);
    // No team without the data processing agreement; which version and when stays with the company.
    for (const sozlesme of [undefined, "2020-01-01"]) {
      const red = await service("/companies", { eposta: "ada@acme.test", ad_soyad: "Ada", tur: "SIRKET", ad: "Sözleşmesiz", sozlesme });
      expect(red.statusCode).toBe(400);
    }
    const { rows: sozlesmeler } = await owner.query("SELECT tur, sozlesme_surumu AS surum, sozlesme_zamani IS NOT NULL AS zaman FROM companies WHERE id = ANY($1) ORDER BY tur", [[acme.sirket_id, solo.sirket_id]]);
    expect(sozlesmeler).toEqual([{ tur: "KISISEL", surum: null, zaman: false }, { tur: "SIRKET", surum: PROCESSING_AGREEMENT_VERSION, zaman: true }]);
    const m = (await service("/memberships", { eposta: "ADA@acme.test" })).json();
    expect(m.uyelikler.map((u: Membership) => u.sirket_adi)).toEqual(["Acme", "Kişisel alanım"]);

    const ben = (await call(acme, "GET", "/manage/me")).json();
    expect(ben).toMatchObject({ genel_mudur: true, sirket: { ad: "Acme", tur: "SIRKET", ana: false } });
    expect((await call(home, "GET", "/manage/me")).json().sirket).toMatchObject({ id: HOME_COMPANY, ana: true });
    expect((await call(acme, "GET", "/leave-types")).statusCode).not.toBe(500);
  });

  it("the same personnel number means a different person in each company", async () => {
    const names = async (who: { sirket_id?: string; crm_personel_id: string }) => (await call(who, "GET", "/manage/employees?durum=aktif")).json().personel.map((p: { ad_soyad: string }) => p.ad_soyad);
    expect(await names(home)).toEqual(["İlk Şirket Kurucusu"]);
    expect(await names(acme)).toEqual(["Ada Kurucu"]);
    expect((await call({ ...home, sirket_id: randomUUID() }, "GET", "/manage/me")).statusCode).toBe(403);
    expect((await call(home, "GET", "/manage/me", undefined, { sirket: "x" })).statusCode).toBe(401);
  });

  it("another company's records do not exist: reading, changing, linking by id", async () => {
    expect((await call(acme, "PATCH", `/manage/employees/${homeId}`, { sehir: "Ankara" })).statusCode).toBe(404);
    const unit = (await owner.query(`SELECT id FROM org_units WHERE crm_birim_id = 'B-0002' AND sirket_id = $1`, [HOME_COMPANY])).rows[0].id;
    expect((await call(acme, "POST", "/manage/invites", { eposta: "x@y.test", birim_id: unit })).statusCode).toBe(404);
    const hr = await runInCompany(acme.sirket_id, () => queryRows<{ n: number }>(db, sql`SELECT count(*)::int AS n FROM employees`));
    expect(hr).toEqual([{ n: 1 }]);
    // Writing with another company's id is refused by the database itself.
    await expect(runInCompany(acme.sirket_id, () => db.execute(sql`UPDATE employees SET sirket_id = ${HOME_COMPANY}`))).rejects.toThrow();
    await expect(runInCompany(acme.sirket_id, () => db.execute(sql`INSERT INTO offices (id, ad, sirket_id) VALUES (77, 'Sızıntı', ${HOME_COMPANY})`))).rejects.toThrow();
  });

  it("HR sees everyone, but only in their own company (views and live status run past row security)", async () => {
    const ada = (await owner.query<{ id: string }>(`SELECT id FROM employees WHERE sirket_id = $1`, [acme.sirket_id])).rows[0]!.id;
    for (const [kim, sirket] of [[ada, acme.sirket_id], [homeId, HOME_COMPANY]]) {
      await owner.query(`INSERT INTO daily_summaries (employee_id, is_gunu, gun_durumu, mesai_sn, net_calisma_sn, aktif_sn, toplanti_sn, mola_sn, saha_sn, aciklanmamis_sn, beklenen_sn, tatil_calismasi_sn, gunluk_sinir_asildi, sirket_id)
        VALUES ($1, '2026-12-01', 'NORMAL', 1, 1, 1, 0, 0, 0, 0, 1, 0, false, $2)`, [kim, sirket]);
    }
    const gorunen = (sirket: string, izleyen: string) =>
      runInCompany(sirket, () =>
        withViewer(db, { employeeId: izleyen, ik: true }, async (v) => {
          const out: Record<string, string[]> = {};
          for (const kaynak of ["gtts_canli_gorunenler() AS x(employee_id)", "mesai_ozetleri", "gelis_cikis_ozetleri", "daily_summaries"]) {
            out[kaynak] = (await queryRows<{ employee_id: string }>(v, sql.raw(`SELECT DISTINCT employee_id FROM ${kaynak}`))).map((r) => r.employee_id);
          }
          return out;
        }),
      );
    for (const [sirket, kim] of [[acme.sirket_id, ada], [HOME_COMPANY, homeId]] as const) {
      for (const [kaynak, kisiler] of Object.entries(await gorunen(sirket, kim))) expect(kisiler, kaynak).toEqual([kim]);
    }
    const ozet = await call(acme, "GET", "/summaries?tarih=2026-12-01");
    expect(ozet.body).not.toContain("İlk Şirket");
  });

  it("people join only by accepting an invitation to their own email", async () => {
    const birim = (await runInCompany(acme.sirket_id, () => queryRows<{ id: string }>(db, sql`SELECT id FROM org_units WHERE crm_birim_id = 'B-0002'`)))[0]!.id;
    const ise = { ad_soyad: "Zorla Eklenen", eposta: "zorla@x.test", birim_id: birim, ofis_kodu: null, calisma_turu: "TAM_ZAMANLI" };
    expect((await call(acme, "POST", "/manage/employees", ise)).statusCode).toBe(403);
    expect((await call(solo, "POST", "/manage/invites", { eposta: "can@acme.test", birim_id: (await runInCompany(solo.sirket_id, () => queryRows<{ id: string }>(db, sql`SELECT id FROM org_units WHERE crm_birim_id = 'B-0002'`)))[0]!.id })).statusCode).toBe(403);
    const d = await call(acme, "POST", "/manage/invites", { eposta: "Can@acme.test", birim_id: birim });
    expect(d.statusCode, d.body).toBe(201);
    const again = await call(acme, "POST", "/manage/invites", { eposta: "can@acme.test", birim_id: birim });
    expect(again.json().id).toBe(d.json().id);
    const id = d.json().id as string;
    expect((await service("/memberships", { eposta: "can@acme.test" })).json()).toMatchObject({ uyelikler: [], davetler: [{ id, sirket_adi: "Acme", davet_eden: "Ada Kurucu" }] });
    expect((await service(`/invites/${id}/answer`, { eposta: "baska@acme.test", ad_soyad: "Başka", kabul: true })).statusCode).toBe(404);
    const kabul = await service(`/invites/${id}/answer`, { eposta: "can@acme.test", ad_soyad: "Can Çalışan", kabul: true });
    expect(kabul.json().uyelik).toMatchObject({ sirket_adi: "Acme", crm_personel_id: "P-0002" });
    expect((await service(`/invites/${id}/answer`, { eposta: "can@acme.test", ad_soyad: "Can", kabul: true })).statusCode).toBe(404);
    // An ordinary member cannot invite, and the sign-in email cannot be swapped by the manager.
    const can = kabul.json().uyelik as Membership;
    expect((await call(can, "POST", "/manage/invites", { eposta: "z@acme.test", birim_id: birim })).statusCode).toBe(403);
    const canId = (await runInCompany(acme.sirket_id, () => queryRows<{ id: string }>(db, sql`SELECT id FROM employees WHERE crm_personel_id = 'P-0002'`)))[0]!.id;
    expect((await call(acme, "PATCH", `/manage/employees/${canId}`, { eposta: "yeni@acme.test" })).statusCode).toBe(403);
  });

  it("rights of the first company's CRM roles do not apply elsewhere; server health stays with the first company", async () => {
    const can = { sirket_id: acme.sirket_id, crm_personel_id: "P-0002" };
    expect((await call(can, "GET", "/manage/me", undefined, { roller: ["IK", "SISTEM_YONETICISI"] })).json().yetkiler).toEqual([]);
    expect((await call(acme, "GET", "/admin/health")).statusCode).toBe(403);
    expect((await call(acme, "GET", "/admin/devices")).json()).toMatchObject({ cihazlar: [] });
    expect((await call(home, "GET", "/admin/health")).statusCode).toBe(200);
  });

  describe("computers", () => {
    let mac: RegisteredDevice;
    beforeAll(async () => {
      const claims = { sirket: acme.sirket_id };
      const scoped: TestAuth = { ...auth, agentToken: (sub, c = {}) => auth.agentToken(sub, { ...c, ...claims }) };
      mac = await registerDevice(app, scoped, "P-0001", { platform: "linux", cihaz_adi: "ada-laptop" });
    });

    it("a computer belongs to one company; a token of another one is refused", async () => {
      const row = await owner.query(`SELECT d.sirket_id, e.ad_soyad FROM devices d JOIN employees e ON e.id = d.employee_id WHERE d.id = $1`, [mac.deviceId]);
      expect(row.rows).toEqual([{ sirket_id: acme.sirket_id, ad_soyad: "Ada Kurucu" }]);
      expect((await app.inject({ method: "GET", url: "/api/v1/agent/account", headers: mac.headers })).json().ad_soyad).toBe("Ada Kurucu");
      // Same personnel number, first company's token (no claim) with Acme's certificate.
      const yabanci = { ...mac.headers, authorization: `Bearer ${await auth.agentToken("P-0001")}` };
      expect((await app.inject({ method: "GET", url: "/api/v1/agent/account", headers: yabanci })).statusCode).toBe(403);
    });

    it("events are stored in the computer's company and stay invisible to the others", async () => {
      await app.inject({ method: "POST", url: "/api/v1/agent/day/bugun/start", headers: mac.headers });
      const now = new Date().toISOString();
      const r = await app.inject({
        method: "POST", url: "/api/v1/agent/events", headers: mac.headers,
        payload: { device_id: mac.deviceId, gonderim_zamani: now, ag_gecidi_mac: "AA:BB:CC:DD:EE:FF", events: [{ event_uuid: randomUUID(), tip: "UNLOCK", cihaz_zamani: now }] },
      });
      expect(r.statusCode, r.body).toBeLessThan(300);
      expect((await owner.query(`SELECT DISTINCT sirket_id FROM agent_events`)).rows).toEqual([{ sirket_id: acme.sirket_id }]);
      expect(await runInCompany(HOME_COMPANY, () => queryRows(db, sql`SELECT id FROM agent_events`))).toEqual([]);
    });

    it("EKYP's card: own companies, pause and resume, disconnect only one's own computer", async () => {
      expect((await hook("/account", { eposta: "ada@acme.test" }, "yanlis-anahtar-0123456789abcdef01234567")).statusCode).toBe(401);
      const k = await hook("/account", { eposta: "Ada@acme.test" });
      expect(k.statusCode, k.body).toBe(200);
      expect(k.json().uyelikler).toMatchObject([
        { sirket_adi: "Acme", takip_acik: true, bugun: { net_calisma_sn: expect.any(Number) }, cihazlar: [{ id: mac.deviceId, ad: "ada-laptop", durum: "AKTIF" }] },
        { sirket_adi: "Kişisel alanım", tur: "KISISEL", cihazlar: [] },
      ]);
      const takip = async (acik: boolean, eposta = "ada@acme.test") => hook("/account", { eposta, takip: { sirket_id: acme.sirket_id, acik } });
      expect((await takip(false)).json().uyelikler[0].takip_acik).toBe(false);
      const cfg = (await app.inject({ method: "GET", url: "/api/v1/agent/config", headers: mac.headers })).json();
      expect(cfg.toplama_pencereleri.some((w: { baslangic: string; bitis: string }) => new Date(w.baslangic) <= new Date() && new Date() < new Date(w.bitis))).toBe(false);
      expect((await takip(true)).json().uyelikler[0].takip_acik).toBe(true);
      expect((await app.inject({ method: "POST", url: "/api/v1/agent/day/bugun/pause", headers: mac.headers })).statusCode).toBe(200);
      expect((await hook("/account", { eposta: "ada@acme.test" })).json().uyelikler[0].takip_acik).toBe(false);
      expect((await takip(false, "kurucu@ilk.test")).statusCode).toBe(404);
      expect((await hook("/account", { eposta: "can@acme.test", cihaz_ayir: mac.deviceId })).statusCode).toBe(404);
      const ayir = await hook("/account", { eposta: "ada@acme.test", cihaz_ayir: mac.deviceId });
      expect(ayir.json().uyelikler[0].cihazlar).toEqual([]);
      expect((await app.inject({ method: "GET", url: "/api/v1/agent/account", headers: mac.headers })).statusCode).toBe(410);
      expect((await hook("/account", { eposta: "kimse@yok.test" })).json()).toEqual({ uyelikler: [], davetler: [], indirme: { windows: null, linux: false } });
    });
  });

  it("a meeting with people of two companies reaches each one with its own people", async () => {
    const t = {
      id: "m-1", baslangic: "2026-12-20T10:00:00Z", bitis: "2026-12-20T11:00:00Z", duzenleyen: "kurucu@ilk.test",
      katilimcilar: [{ eposta: "kurucu@ilk.test", yanit: "KATILIYOR" }, { eposta: "can@acme.test", yanit: "KATILIYOR" }, { eposta: "disari@x.test", yanit: "KATILIYOR" }],
    };
    const olay = (toplanti: object, n: number) => ({ olay_id: randomUUID(), tur: "OLUSTURULDU", degisiklik_zamani: new Date(Date.now() + n).toISOString(), toplanti });
    const r = await hook("", olay(t, 0));
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json()).toMatchObject({ durum: "ISLENDI", eslesen: 2, eslesmeyen: 1 });
    const rows = async () => (await owner.query(`SELECT e.eposta, c.sirket_id = e.sirket_id AS ayni FROM calendar_events c JOIN employees e ON e.id = c.employee_id WHERE harici_id = 'm-1' ORDER BY 1`)).rows;
    expect(await rows()).toEqual([{ eposta: "can@acme.test", ayni: true }, { eposta: "kurucu@ilk.test", ayni: true }]);
    // Can leaves the meeting: Acme has nobody in it any more and must be told.
    const son = await hook("", olay({ ...t, katilimcilar: [t.katilimcilar[0]] }, 1000));
    expect(son.json()).toMatchObject({ durum: "ISLENDI", eslesen: 1, eslesmeyen: 0 });
    expect(await rows()).toEqual([{ eposta: "kurucu@ilk.test", ayni: true }]);
  });

  describe("administrators and the EKYP management", () => {
    const can = () => ({ sirket_id: acme.sirket_id, crm_personel_id: "P-0002" });
    const idOf = async (no: string) => (await owner.query<{ id: string }>(`SELECT id FROM employees WHERE sirket_id = $1 AND crm_personel_id = $2`, [acme.sirket_id, no])).rows[0]!.id;
    const teams = async (path = "", payload?: object) =>
      app.inject({ method: payload ? "POST" : "GET", url: `/api/v1/platform/teams${path}`, ...(payload ? { payload } : {}), headers: { authorization: `Bearer ${await auth.serviceToken()}` } });
    const change = (degisiklik: object, id = acme.sirket_id) => teams(`/${id}`, { yapan: "P-0001", degisiklik });

    it("an administrator has the owner's rights and view, but cannot take the company", async () => {
      const [ada, canId] = [await idOf("P-0001"), await idOf("P-0002")];
      // A day on which both were already members.
      const gun = (await owner.query(`SELECT max(baslangic)::text AS gun FROM unit_memberships WHERE sirket_id = $1`, [acme.sirket_id])).rows[0].gun as string;
      await owner.query(`INSERT INTO daily_summaries (employee_id, is_gunu, gun_durumu, mesai_sn, net_calisma_sn, aktif_sn, toplanti_sn, mola_sn, saha_sn, aciklanmamis_sn, beklenen_sn, tatil_calismasi_sn, gunluk_sinir_asildi, sirket_id)
        VALUES ($1, $2, 'NORMAL', 1, 1, 1, 0, 0, 0, 0, 1, 0, false, $3)`, [ada, gun, acme.sirket_id]);
      const gorur = async () => (await call(can(), "GET", `/summaries?from=${gun}&to=${gun}`)).json().ozetler.find((o: { calisan: { employee_id: string } }) => o.calisan.employee_id === ada)?.gorunum ?? null;
      expect(await gorur()).toBe("GELIS_CIKIS");
      expect((await call(can(), "PUT", `/manage/employees/${ada}/admin`, { yonetici: true })).statusCode).toBe(403);
      const r = await call(acme, "PUT", `/manage/employees/${canId}/admin`, { yonetici: true });
      expect(r.json(), r.body).toMatchObject({ sirket_yoneticisi: true, genel_mudur: false });
      expect((await call(can(), "GET", "/manage/me")).json()).toMatchObject({ genel_mudur: true, sahip: false });
      expect((await call(acme, "GET", "/manage/me")).json()).toMatchObject({ genel_mudur: true, sahip: true });
      expect(await gorur()).toBe("TAM");
      expect((await call(can(), "GET", "/manage/employees")).json().personel).toHaveLength(2);
      expect((await call(can(), "GET", "/admin/devices")).statusCode).toBe(200);
      // The owner stays out of reach, and so does one's own role.
      const kok = (await owner.query(`SELECT id FROM org_units WHERE sirket_id = $1 AND ust_birim_id IS NULL`, [acme.sirket_id])).rows[0].id;
      expect((await call(can(), "PATCH", `/manage/units/${kok}`, { yonetici_id: canId })).statusCode).toBe(403);
      expect((await call(can(), "PATCH", `/manage/employees/${ada}`, { sehir: "Ankara" })).statusCode).toBe(403);
      expect((await call(can(), "PUT", `/manage/employees/${ada}/admin`, { yonetici: false })).statusCode).toBe(409);
      expect((await call(can(), "PUT", `/manage/employees/${canId}/admin`, { yonetici: false })).statusCode).toBe(403);
      // Nothing of it reaches another company.
      expect((await call(can(), "GET", `/manage/employees/${homeId}/permissions`)).statusCode).toBe(404);
      expect((await call(acme, "PUT", `/manage/employees/${homeId}/admin`, { yonetici: true })).statusCode).toBe(404);
      const gorunen = await runInCompany(acme.sirket_id, () => queryRows<{ ok: boolean }>(db, sql`SELECT gtts_yonetir(${canId}::uuid, ${homeId}::uuid, current_date) AS ok`));
      expect(gorunen).toEqual([{ ok: false }]);
      expect((await service("/memberships", { eposta: "can@acme.test" })).json().uyelikler[0]).toMatchObject({ yonetici: true, askida: false });
      expect((await call(solo, "PUT", `/manage/employees/${randomUUID()}/admin`, { yonetici: true })).statusCode).toBe(403);
    });

    it("a request that waits for the owner is in the administrator's queue too", async () => {
      const { ownsQueue } = await import("../src/approvals/approver.js");
      const [ada, canId] = [await idOf("P-0001"), await idOf("P-0002")];
      const yeni = randomUUID();
      const birim = (await owner.query(`SELECT id FROM org_units WHERE sirket_id = $1 AND crm_birim_id = 'B-0002'`, [acme.sirket_id])).rows[0].id;
      await owner.query(`INSERT INTO employees (id, crm_personel_id, ad_soyad, sirket_id) VALUES ($1, 'P-0003', 'Ece Üye', $2)`, [yeni, acme.sirket_id]);
      await owner.query(`INSERT INTO unit_memberships (employee_id, unit_id, baslangic, sirket_id) VALUES ($1, $2, '2026-01-01', $3)`, [yeni, birim, acme.sirket_id]);
      const kuyruk = (kim: string) => runInCompany(acme.sirket_id, () => ownsQueue(db, kim, false, yeni, "2026-12-16"));
      expect([await kuyruk(ada), await kuyruk(canId), await kuyruk(yeni)]).toEqual([true, true, false]);
    });

    it("somebody with single permissions cannot touch an administrator", async () => {
      const [canId, eceId] = [await idOf("P-0002"), await idOf("P-0003")];
      const ece = { sirket_id: acme.sirket_id, crm_personel_id: "P-0003" };
      const kok = (await owner.query(`SELECT id FROM org_units WHERE sirket_id = $1 AND ust_birim_id IS NULL`, [acme.sirket_id])).rows[0].id;
      for (const yetki of ["PERSONEL_GORUNTULE", "PERSONEL_DUZENLE", "PERSONEL_CIKAR", "MESAI_DUZENLE"])
        await owner.query(`INSERT INTO permission_assignments (id, employee_id, yetki, birim_id, veren_id, sirket_id) VALUES ($1, $2, $3, $4, $5, $6)`, [randomUUID(), eceId, yetki, kok, canId, acme.sirket_id]);
      expect((await call(ece, "GET", "/manage/employees")).json().personel).toHaveLength(3);
      expect((await call(ece, "PATCH", `/manage/employees/${canId}`, { eposta: "ele@gecir.test" })).statusCode).toBe(403);
      expect((await call(ece, "PUT", `/manage/employees/${eceId}/admin`, { yonetici: true })).statusCode).toBe(403);
      await owner.query(`DELETE FROM permission_assignments WHERE employee_id = $1`, [eceId]);
    });

    it("the management sees every team's size, not its hours; people and other tokens cannot ask", async () => {
      const r = (await teams()).json();
      expect(r.kisisel_alan).toBe(1);
      expect(r.ekipler).toMatchObject([{ id: HOME_COMPANY, ana: true }, { ad: "Acme", ana: false, kisi: 3, yonetici: 2, sahip: { ad: "Ada Kurucu" }, askiya_alinma: null }]);
      const d = await teams(`/${acme.sirket_id}`);
      expect(d.json().uyeler.map((u: { ad: string; rol: string }) => [u.ad, u.rol])).toEqual([["Ada Kurucu", "SAHIP"], ["Can Çalışan", "YONETICI"], ["Ece Üye", "UYE"]]);
      expect(d.body).not.toMatch(/calisma|mesai|gelis/);
      expect((await teams(`/${solo.sirket_id}`)).statusCode).toBe(404);
      for (const who of [acme, home]) expect((await call(who, "GET", "/platform/teams")).statusCode).toBe(401);
    });

    it("renames, hands over and suspends a team; the team's own log says who did it", async () => {
      expect((await change({ islem: "AD", ad: "Acme Stüdyo" })).json().ekip.ad).toBe("Acme Stüdyo");
      expect((await call(acme, "GET", "/manage/me")).json().sirket.ad).toBe("Acme Stüdyo");
      const canId = await idOf("P-0002");
      expect((await change({ islem: "SAHIP", employee_id: canId })).json().uyeler.map((u: { rol: string }) => u.rol)).toEqual(["YONETICI", "SAHIP", "UYE"]);
      expect((await call(can(), "GET", "/manage/me")).json().sahip).toBe(true);
      expect((await change({ islem: "SAHIP", employee_id: homeId })).statusCode).toBe(409);

      const mac = await registerDevice(app, { ...auth, agentToken: (sub, c = {}) => auth.agentToken(sub, { ...c, sirket: acme.sirket_id }) }, "P-0002", { platform: "linux", cihaz_adi: "can-pc" });
      const hesap = () => app.inject({ method: "GET", url: "/api/v1/agent/account", headers: mac.headers });
      expect((await change({ islem: "ASKI", askida: true, gerekce: "Kötüye kullanım" })).json().ekip.aski_gerekce).toBe("Kötüye kullanım");
      expect((await call(can(), "GET", "/manage/me")).statusCode).toBe(403);
      // 403 with this code makes the agent stop and wait; 410 would make it forget the computer.
      expect([(await hesap()).statusCode, (await hesap()).json().kod]).toEqual([403, "CIHAZ_DEVRE_DISI"]);
      expect((await service("/memberships", { eposta: "can@acme.test" })).json().uyelikler[0].askida).toBe(true);
      expect((await hook("/account", { eposta: "can@acme.test" })).json().uyelikler).toEqual([]);
      await change({ islem: "ASKI", askida: false });
      expect([(await hesap()).statusCode, (await call(can(), "GET", "/manage/me")).statusCode]).toEqual([200, 200]);

      const log = (await call(can(), "GET", "/manage/audit?islem=SIRKET_ASKIYA_AL")).json().kayitlar;
      expect(log).toMatchObject([{ yapan: { ad: "EKYP yönetimi" }, ayrinti: { gerekce: "Kötüye kullanım" } }]);
      const bizde = await owner.query(`SELECT count(*)::int AS n FROM audit_log WHERE islem = 'EKIP_YONETIMI' AND yapan = $1 AND sirket_id = $2`, [homeId, HOME_COMPANY]);
      expect(bizde.rows[0].n).toBeGreaterThanOrEqual(4);
      for (const c of [{ islem: "ASKI", askida: true }, { islem: "SAHIP", employee_id: homeId }]) expect((await change(c, HOME_COMPANY)).statusCode).toBe(409);
    });

    it("only the management goes past the limit of three teams", async () => {
      const kur = (ek = {}) => service("/companies", { eposta: "yonetim@ekyp.test", ad_soyad: "Yönetim", tur: "SIRKET", ad: "Ekip", sozlesme: PROCESSING_AGREEMENT_VERSION, ...ek });
      for (let i = 0; i < 3; i++) expect((await kur()).statusCode).toBe(201);
      expect((await kur()).statusCode).toBe(409);
      expect((await kur({ sinirsiz: true })).statusCode).toBe(201);
    });
  });

  it("background jobs work through every company in its own scope", async () => {
    const r = await runDailyCompute(db, new Date());
    expect(r.calisti).toBe(true);
    const ozet = await owner.query(`SELECT count(*)::int AS n, bool_and(s.sirket_id = e.sirket_id) AS ayni FROM recompute_queue s JOIN employees e ON e.id = s.employee_id`);
    expect(ozet.rows[0].ayni ?? true).toBe(true);
    const muhur = await owner.query(`SELECT count(*)::int AS n FROM evidence_seals s WHERE NOT EXISTS (SELECT 1 FROM companies c WHERE c.id = s.sirket_id)`);
    expect(muhur.rows[0].n).toBe(0);
    await runHealthChecks(db, { quotaBytes: 1 }, new Date());
    expect((await owner.query(`SELECT DISTINCT sirket_id FROM system_alarms WHERE tur LIKE 'DEPO%' OR tur LIKE 'YEDEK%'`)).rows.every((x) => x.sirket_id === HOME_COMPANY)).toBe(true);
  });
});
