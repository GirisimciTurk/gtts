/**
 * verimx7 task sync: the inbound hook (/hooks/ekyp/gorev), the outbound triggers, the sender job and the morning plan
 * sections. The app and the sender run with the production role (gtts_app) so missing grants show.
 * Skipped without TEST_DATABASE_URL; the database is reset.
 */
import { createHmac, randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { CompanyPool, createDb } from "../src/db/client.js";
import { migrate } from "../src/db/migrate.js";
import { addDays, businessDayOf, zonedToUtc } from "../src/compute/tz.js";
import { ekypSignature } from "../src/routes/ekyp.js";
import { MAX_ATTEMPTS, runTaskSync, type FetchLike } from "../src/jobs/task-sync.js";
import { createTestAuth, registerDevice, type RegisteredDevice } from "./helpers/auth.js";
import { appRolePool } from "./helpers/app-role.js";
import { openCollection } from "./helpers/toplama.js";

const url = process.env.TEST_DATABASE_URL;
const TZ = "Europe/Istanbul";
const SECRET = "ekyp-paylasilan-anahtar-0123456789abcdef";
const EKYP = "https://api.ekyp.test";

describe.skipIf(!url)("verimx7 task sync", () => {
  let pool: pg.Pool;
  let appPool: pg.Pool;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let ali: RegisteredDevice;
  let ayse: RegisteredDevice;
  const id = { ali: randomUUID(), ayse: randomUUID(), mehmet: randomUUID() };
  const kok = randomUUID();
  const bugun = businessDayOf(new Date(), TZ);

  type Gorev = {
    harici_id: string;
    proje?: { harici_id: string; ad: string } | null;
    baslik: string;
    durum: "ACIK" | "TAMAMLANDI" | "SILINDI";
    son_tarih?: string | null;
    oncelik?: number;
    atananlar: string[];
    olusturan?: string | null;
  };
  const olay = (gorev: Gorev, degisiklik_zamani = new Date().toISOString()) => ({ olay_id: randomUUID(), degisiklik_zamani, gorev });
  const hook = (body: object, opts: { zaman?: number; imza?: string | null } = {}) => {
    const govde = JSON.stringify(body);
    const ts = String(opts.zaman ?? Math.floor(Date.now() / 1000));
    const headers: Record<string, string> = { "content-type": "application/json", "x-ekyp-timestamp": ts };
    if (opts.imza !== null) headers["x-ekyp-signature"] = opts.imza ?? ekypSignature(SECRET, ts, govde);
    return app.inject({ method: "POST", url: "/api/v1/hooks/ekyp/gorev", headers, payload: govde });
  };
  const call = (d: RegisteredDevice, method: "GET" | "POST" | "PUT" | "PATCH", path: string, payload?: object) =>
    app.inject({ method, url: `/api/v1${path}`, headers: d.headers, ...(payload ? { payload } : {}) });
  const copies = async (harici: string) =>
    (await pool.query(`SELECT id, atanan_id, olusturan_id, baslik, durum, proje_id, son_tarih, oncelik FROM tasks WHERE harici_id = $1 ORDER BY atanan_id`, [harici])).rows;
  const copyOf = async (harici: string, kim: string) => (await copies(harici)).find((r) => r.atanan_id === kim)!;
  const outbox = async () =>
    (await pool.query(`SELECT id, task_id, eylem, govde, durum, deneme, son_hata FROM task_sync_outbox ORDER BY sira`)).rows as {
      id: string; task_id: string; eylem: string; govde: Record<string, unknown>; durum: string; deneme: number; son_hata: string | null;
    }[];

  const g1: Gorev = {
    harici_id: "verimx7:1",
    proje: { harici_id: "verimx7:45", ad: "Web Sitesi" },
    baslik: "Ana sayfayı yenile",
    durum: "ACIK",
    son_tarih: null,
    oncelik: 3,
    atananlar: ["ALI@acme.test", "ayse@acme.test", "yabanci@disari.test"],
    olusturan: "mehmet@acme.test",
  };

  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: url });
    await admin.connect();
    await admin.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await admin.end();
    await migrate(url!, () => {});
    pool = new CompanyPool({ connectionString: url });
    appPool = appRolePool(url!);
    await pool.query(`INSERT INTO offices (id, ad) VALUES (1, 'Merkez')`);
    await pool.query(
      `INSERT INTO employees (id, crm_personel_id, office_id, mesai_baslangic, mesai_bitis, ad_soyad, eposta) VALUES
         ($1, 'CRM-1', 1, '09:00', '18:00', 'Ali Kaya', 'ali@acme.test'), ($2, 'CRM-2', 1, '09:00', '18:00', 'Ayşe Demir', 'Ayse@Acme.test'),
         ($3, 'CRM-3', 1, '09:00', '18:00', 'Mehmet Yılmaz', 'mehmet@acme.test')`,
      [id.ali, id.ayse, id.mehmet],
    );
    await pool.query(`INSERT INTO org_units (id, crm_birim_id, ad, tur) VALUES ($1, 'K', 'Acme', 'SIRKET')`, [kok]);
    const ekip = randomUUID();
    await pool.query(`INSERT INTO org_units (id, crm_birim_id, ad, tur, ust_birim_id) VALUES ($1, 'E', 'Ekip', 'EKIP', $2)`, [ekip, kok]);
    await pool.query(`INSERT INTO unit_memberships (employee_id, unit_id, baslangic) VALUES ($1, $3, '2026-01-01'), ($2, $3, '2026-01-01')`, [id.ali, id.ayse, ekip]);
    // A project of the same name with no link yet: the verimx7 project is linked to it.
    await pool.query(`INSERT INTO projects (id, unit_id, ad) VALUES ($1, $2, 'mobil')`, [randomUUID(), kok]);
    const auth = await createTestAuth();
    app = await buildApp(createDb(appPool), { logger: false }, { userAuth: auth.userAuth, agentAuth: auth.agentAuth, ekypHookSecret: SECRET });
    await openCollection(pool);
    ali = await registerDevice(app, auth, "CRM-1");
    ayse = await registerDevice(app, auth, "CRM-2");
  });

  afterAll(async () => {
    await app?.close();
    await appPool?.end();
    await pool?.end();
  });

  it("rejects unsigned, wrongly signed or stale requests", async () => {
    expect((await hook(olay(g1), { imza: null })).statusCode).toBe(401);
    expect((await hook(olay(g1), { imza: "sha256=" + "0".repeat(64) })).statusCode).toBe(401);
    expect((await hook(olay(g1), { zaman: Math.floor(Date.now() / 1000) - 600 })).statusCode).toBe(401);
    expect(await copies("verimx7:1")).toEqual([]);
    const auth = await createTestAuth();
    const keyless = await buildApp(createDb(appPool), { logger: false }, { userAuth: auth.userAuth });
    const res = await keyless.inject({ method: "POST", url: "/api/v1/hooks/ekyp/gorev", headers: { "content-type": "application/json" }, payload: "{}" });
    expect(res.statusCode).toBe(503);
    await keyless.close();
  });

  it("writes one copy per assignee, creates the project under the company unit and notifies; nothing goes back", async () => {
    const res = await hook(olay(g1));
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ islenen: 2 });
    const rows = await copies("verimx7:1");
    expect(rows.map((r) => r.atanan_id).sort()).toEqual([id.ali, id.ayse].sort());
    for (const r of rows) expect(r).toMatchObject({ olusturan_id: id.mehmet, baslik: "Ana sayfayı yenile", durum: "ACIK", oncelik: 3, son_tarih: null });
    const { rows: [p] } = await pool.query(`SELECT id, ad, unit_id, harici_id FROM projects WHERE harici_id = 'verimx7:45'`);
    expect(p).toMatchObject({ ad: "Web Sitesi", unit_id: kok });
    expect(rows[0].proje_id).toBe(p.id);
    const { rows: bildirim } = await pool.query(`SELECT alici_id FROM notifications WHERE tur = 'GOREV' ORDER BY alici_id`);
    expect(bildirim.map((b) => b.alici_id)).toEqual([id.ali, id.ayse].sort());
    expect(await outbox()).toEqual([]);
  });

  it("links a same-named project and applies an event once; an older change is ignored", async () => {
    const g2: Gorev = { harici_id: "verimx7:2", proje: { harici_id: "verimx7:46", ad: "Mobil" }, baslik: "Uygulama ikonu", durum: "ACIK", atananlar: ["ali@acme.test"] };
    const o = olay(g2);
    expect((await hook(o)).json()).toEqual({ islenen: 1 });
    expect((await hook(o)).json()).toEqual({ islenen: 0 });
    const { rows } = await pool.query(`SELECT ad, harici_id FROM projects WHERE lower(ad) = 'mobil'`);
    expect(rows).toEqual([{ ad: "mobil", harici_id: "verimx7:46" }]);
    // The copy has no creator: the assignee is its creator (it is their own task).
    expect((await copyOf("verimx7:2", id.ali)).olusturan_id).toBe(id.ali);

    const eski = olay({ ...g1, baslik: "Eski başlık" }, new Date(Date.now() - 3600_000).toISOString());
    expect((await hook(eski)).json()).toEqual({ islenen: 0 });
    expect((await copyOf("verimx7:1", id.ali)).baslik).toBe("Ana sayfayı yenile");
    // The same state again (e.g. the echo of SyncHUB's own action) writes nothing.
    expect((await hook(olay(g1))).json()).toEqual({ islenen: 0 });
  });

  it("queues the right action for each change made in SyncHUB", async () => {
    const kopya = (await copyOf("verimx7:1", id.ali)).id;
    const proje = (await copyOf("verimx7:1", id.ali)).proje_id;
    expect((await call(ali, "PUT", `/agent/day/${bugun}/plan`, { gorevler: [kopya] })).statusCode).toBe(200);
    expect((await call(ali, "PUT", `/agent/day/${bugun}/work/${kopya}`, { tamamlandi: true })).statusCode).toBe(200);
    expect((await call(ali, "PUT", `/agent/day/${bugun}/work/${kopya}`, { tamamlandi: false })).statusCode).toBe(200);
    // Quick add without a project: the verimx7 project of the last planned synced task.
    const eklendi = await call(ali, "POST", `/agent/day/${bugun}/work`, { baslik: "Hızlı iş" });
    expect(eklendi.statusCode, eklendi.body).toBe(200);
    const { rows: [hizli] } = await pool.query(`SELECT id, proje_id FROM tasks WHERE baslik = 'Hızlı iş'`);
    expect(hizli.proje_id).toBe(proje);
    expect((await call(ali, "PATCH", `/agent/tasks/${hizli.id}`, { iptal: true })).statusCode).toBe(200);
    const ajanGorevi = randomUUID();
    expect((await call(ali, "POST", "/agent/tasks", { id: ajanGorevi, baslik: "Ajandan iş" })).statusCode).toBe(201);
    // A task outside verimx7 stays in SyncHUB: nothing is queued for it.
    const yerel = randomUUID();
    await pool.query(`INSERT INTO tasks (id, atanan_id, olusturan_id, baslik) VALUES ($1, $2, $2, 'Yerel iş')`, [yerel, id.ali]);
    await pool.query(`UPDATE tasks SET durum = 'TAMAMLANDI' WHERE id = $1`, [yerel]);
    // Evening report: marked done during the day, then blocked: reopened first, then the label with the reason.
    expect((await call(ali, "PUT", `/agent/day/${bugun}/work/${kopya}`, { tamamlandi: true })).statusCode).toBe(200);
    const kapat = await call(ali, "POST", `/agent/day/${bugun}/close`, { durumlar: [{ task_id: kopya, durum: "BLOKE", bloke_nedeni: "API anahtarı gelmedi" }] });
    expect(kapat.statusCode, kapat.body).toBe(200);

    const rows = await outbox();
    expect(rows.map((r) => [r.task_id === kopya ? "kopya" : r.task_id === hizli.id ? "hizli" : r.task_id === ajanGorevi ? "ajan" : r.task_id, r.eylem])).toEqual([
      ["kopya", "YAPILIYOR"],
      ["kopya", "TAMAMLA"],
      ["kopya", "AC"],
      ["hizli", "OLUSTUR"],
      ["hizli", "YAPILIYOR"],
      ["hizli", "BIRAK"],
      ["ajan", "OLUSTUR"],
      ["kopya", "TAMAMLA"],
      ["kopya", "AC"],
      ["kopya", "BLOKE"],
    ]);
    expect(rows[0]!.govde).toMatchObject({ kisi: "ali@acme.test", eylem: "YAPILIYOR" });
    expect(rows[3]!.govde).toMatchObject({ eylem: "OLUSTUR", olustur: { proje_harici_id: "verimx7:45", baslik: "Hızlı iş", atanan: "ali@acme.test" } });
    expect(rows[9]!.govde).toMatchObject({ eylem: "BLOKE", bloke_nedeni: "API anahtarı gelmedi" });
    expect(rows.every((r) => r.durum === "BEKLIYOR")).toBe(true);
  });

  it("sends in order per task, signs, stores the created id; 422 is final", async () => {
    const calls: { body: Record<string, unknown>; ts: string; sig: string; url: string }[] = [];
    const fake: FetchLike = async (u, init) => {
      const body = JSON.parse(init.body) as Record<string, unknown>;
      calls.push({ body, ts: init.headers["x-ekyp-timestamp"]!, sig: init.headers["x-ekyp-signature"]!, url: u });
      expect(init.headers["x-ekyp-signature"]).toBe("sha256=" + createHmac("sha256", SECRET).update(`${init.headers["x-ekyp-timestamp"]}.${init.body}`).digest("hex"));
      if (body.eylem === "OLUSTUR") {
        const olustur = body.olustur as { baslik: string };
        if (olustur.baslik === "Ajandan iş") return { status: 422, text: async () => '{"hata":"üye değil"}' };
        return { status: 200, text: async () => JSON.stringify({ harici_id: "verimx7:900" }) };
      }
      return { status: 200, text: async () => JSON.stringify({ harici_id: body.harici_id }) };
    };
    const db = createDb(appPool);
    let rounds = 0;
    for (; rounds < 10; rounds++) {
      const r = await runTaskSync(db, { url: EKYP + "/", secret: SECRET }, fake);
      if (!r.gonderilen && !r.reddedilen && !r.ertelenen) break;
    }
    expect(calls.every((c) => c.url === `${EKYP}/v1/hooks/synchub/gorev`)).toBe(true);
    const sent = calls.map((c) => [c.body.harici_id ?? null, c.body.eylem]);
    // Per task in queue order; the quick task's events wait for its OLUSTUR and then carry the new id.
    const of = (h: string) => sent.filter(([x]) => x === h).map(([, e]) => e);
    expect(of("verimx7:1")).toEqual(["YAPILIYOR", "TAMAMLA", "AC", "TAMAMLA", "AC", "BLOKE"]);
    expect(of("verimx7:900")).toEqual(["YAPILIYOR", "BIRAK"]);
    expect(calls.filter((c) => c.body.eylem === "OLUSTUR")).toHaveLength(2);
    expect(calls[0]!.body).toMatchObject({ olay_id: expect.any(String), zaman: expect.any(String), kisi: "ali@acme.test" });
    const { rows: [hizli] } = await pool.query(`SELECT harici_id FROM tasks WHERE baslik = 'Hızlı iş'`);
    expect(hizli.harici_id).toBe("verimx7:900");
    const rows = await outbox();
    const reddedilen = rows.filter((r) => r.durum === "REDDEDILDI");
    expect(reddedilen.map((r) => r.eylem)).toEqual(["OLUSTUR"]);
    expect(reddedilen[0]!.son_hata).toContain("422");
    expect(rows.filter((r) => r.durum === "GONDERILDI")).toHaveLength(9);
  });

  it("retries with backoff and gives up after the last attempt", async () => {
    await pool.query(`DELETE FROM task_sync_outbox`);
    const kopya = (await copyOf("verimx7:2", id.ali)).id;
    await pool.query(`UPDATE tasks SET durum = 'TAMAMLANDI' WHERE id = $1`, [kopya]);
    const [row] = await outbox();
    expect(row).toMatchObject({ eylem: "TAMAMLA", durum: "BEKLIYOR" });
    let n = 0;
    const down: FetchLike = async () => {
      n++;
      return { status: 503, text: async () => "bakımda" };
    };
    const db = createDb(appPool);
    let now = new Date();
    await runTaskSync(db, { url: EKYP, secret: SECRET }, down, now);
    let [r] = await outbox();
    expect(r).toMatchObject({ durum: "BEKLIYOR", deneme: 1, son_hata: "503: bakımda" });
    // Not due yet: nothing is sent.
    await runTaskSync(db, { url: EKYP, secret: SECRET }, down, new Date(now.getTime() + 1000));
    expect(n).toBe(1);
    for (let i = 1; i < MAX_ATTEMPTS; i++) {
      now = new Date(now.getTime() + 3 * 3600_000);
      await runTaskSync(db, { url: EKYP, secret: SECRET }, down, now);
    }
    [r] = await outbox();
    expect(n).toBe(MAX_ATTEMPTS);
    expect(r).toMatchObject({ durum: "REDDEDILDI", deneme: MAX_ATTEMPTS });
    // A network failure counts as a failed attempt too.
    await pool.query(`UPDATE tasks SET durum = 'ACIK' WHERE id = $1`, [kopya]);
    await runTaskSync(db, { url: EKYP, secret: SECRET }, async () => {
      throw new Error("ECONNREFUSED");
    });
    expect((await outbox()).at(-1)).toMatchObject({ eylem: "AC", durum: "BEKLIYOR", deneme: 1, son_hata: "ECONNREFUSED" });
    await pool.query(`DELETE FROM task_sync_outbox`);
  });

  it("removed assignee: the open copy is cancelled and leaves today's plan; a cancelled copy is not reopened", async () => {
    const kopya = (await copyOf("verimx7:1", id.ayse)).id;
    expect((await call(ayse, "PUT", `/agent/day/${bugun}/plan`, { gorevler: [kopya] })).statusCode).toBe(200);
    await pool.query(`DELETE FROM task_sync_outbox`);
    expect((await hook(olay({ ...g1, atananlar: ["ali@acme.test"] }))).json()).toEqual({ islenen: 1 });
    expect((await copyOf("verimx7:1", id.ayse)).durum).toBe("IPTAL");
    const { rowCount } = await pool.query(
      `SELECT 1 FROM daily_plan_items i JOIN daily_plans p ON p.id = i.plan_id WHERE p.employee_id = $1 AND i.task_id = $2`, [id.ayse, kopya]);
    expect(rowCount).toBe(0);
    expect((await hook(olay(g1))).json()).toEqual({ islenen: 0 });
    expect((await copyOf("verimx7:1", id.ayse)).durum).toBe("IPTAL");
    expect(await outbox()).toEqual([]);
  });

  it("done and reopened in verimx7; deleted cancels the open copies; never echoed", async () => {
    expect((await hook(olay({ ...g1, durum: "TAMAMLANDI" }))).json()).toEqual({ islenen: 1 });
    // The title changes on the cancelled copy too (it stays cancelled).
    expect((await copyOf("verimx7:1", id.ali)).durum).toBe("TAMAMLANDI");
    expect((await hook(olay({ ...g1, durum: "ACIK", son_tarih: "0001-01-01T00:00:00Z", oncelik: 5, baslik: "Yeni ad" }))).json()).toEqual({ islenen: 2 });
    expect(await copyOf("verimx7:1", id.ali)).toMatchObject({ durum: "ACIK", oncelik: 5, son_tarih: null, baslik: "Yeni ad" });
    expect((await hook(olay({ ...g1, durum: "SILINDI" }))).json()).toEqual({ islenen: 1 });
    expect((await copies("verimx7:1")).map((r) => r.durum)).toEqual(["IPTAL", "IPTAL"]);
    expect(await outbox()).toEqual([]);
  });

  it("a task created here whose webhook arrives before EKYP's answer is adopted, not copied", async () => {
    const proje = (await pool.query(`SELECT id FROM projects WHERE harici_id = 'verimx7:46'`)).rows[0].id;
    const gorev = randomUUID();
    const r = await call(ali, "POST", "/agent/tasks", { id: gorev, baslik: "Mağaza görselleri", proje_id: proje });
    expect(r.statusCode, r.body).toBe(201);
    expect((await outbox()).map((o) => o.eylem)).toEqual(["OLUSTUR"]);
    const g3: Gorev = { harici_id: "verimx7:3", proje: { harici_id: "verimx7:46", ad: "Mobil" }, baslik: "Mağaza görselleri", durum: "ACIK", atananlar: ["ali@acme.test"], olusturan: "ali@acme.test" };
    expect((await hook(olay(g3))).json()).toEqual({ islenen: 1 });
    expect((await copies("verimx7:3")).map((c) => c.id)).toEqual([gorev]);
    const ok: FetchLike = async () => ({ status: 200, text: async () => '{"harici_id":"verimx7:3"}' });
    expect(await runTaskSync(createDb(appPool), { url: EKYP, secret: SECRET }, ok)).toMatchObject({ gonderilen: 1 });
    expect((await copies("verimx7:3")).map((c) => c.id)).toEqual([gorev]);
    await pool.query(`DELETE FROM task_sync_outbox`);
  });

  it("morning plan: sections in order, preselection, old fields intact", async () => {
    const t = { dunden: randomUUID(), teslim: randomUUID(), gecikmis: randomUUID(), yeni: randomUUID(), oncelikli: randomUUID(), diger: randomUUID() };
    await pool.query(
      `INSERT INTO tasks (id, atanan_id, olusturan_id, baslik, son_tarih, oncelik, olusturma_zamani) VALUES
         ($1, $7, $7, 'Dünden', NULL, 0, now() - interval '5 days'),
         ($2, $7, $7, 'Bugün teslim', $9, 0, now() - interval '4 days'),
         ($3, $7, $8, 'Gecikmiş', now() - interval '2 days', 0, now() - interval '3 days'),
         ($4, $7, $8, 'Yeni atanan', NULL, 0, now() - interval '2 days'),
         ($5, $7, $7, 'Acil', NULL, 4, now() - interval '1 days'),
         ($6, $7, $7, 'Diğer', now() + interval '10 days', 1, now())`,
      // Due in the last minute of today's business day.
      [t.dunden, t.teslim, t.gecikmis, t.yeni, t.oncelikli, t.diger, id.ayse, id.mehmet, new Date(zonedToUtc(addDays(bugun, 1), "05:00", TZ).getTime() - 60_000).toISOString()],
    );
    const dun = addDays(bugun, -1);
    const { rows: [plan] } = await pool.query(`INSERT INTO daily_plans (id, employee_id, is_gunu) VALUES ($1, $2, $3) RETURNING id`, [randomUUID(), id.ayse, dun]);
    await pool.query(`INSERT INTO daily_plan_items (plan_id, task_id, planli, durum) VALUES ($1, $2, true, 'DEVAM')`, [plan.id, t.dunden]);
    const res = await call(ayse, "GET", `/agent/day/${bugun}/plan`);
    expect(res.statusCode, res.body).toBe(200);
    const list = (res.json().aday_gorevler as { id: string; bolum: string; otomatik_secili: boolean; atandi: boolean; dunden_kalan: boolean; proje_adi: string | null }[])
      .filter((g) => (Object.values(t) as string[]).includes(g.id));
    const name = Object.fromEntries(Object.entries(t).map(([k, v]) => [v, k]));
    expect(list.map((g) => [name[g.id], g.bolum, g.otomatik_secili])).toEqual([
      ["dunden", "DUNDEN_KALAN", true],
      ["gecikmis", "TESLIM", true],
      ["teslim", "TESLIM", true],
      ["yeni", "YENI", true],
      ["oncelikli", "ONCELIKLI", false],
      ["diger", "DIGER", false],
    ]);
    expect(list.find((g) => g.id === t.gecikmis)).toMatchObject({ atandi: true, dunden_kalan: false });
    expect(list.find((g) => g.id === t.dunden)).toMatchObject({ atandi: false, dunden_kalan: true, proje_adi: null });
  });
});
