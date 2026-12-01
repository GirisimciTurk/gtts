/**
 * Satır düzeyi güvenlik: uygulama kodundan bağımsız olarak veritabanı yalnızca izleyenin
 * görebileceği satırları döndürür. TEST_DATABASE_URL tanımlı değilse atlanır; veritabanı sıfırlanır.
 */
import { randomUUID } from "node:crypto";
import pg from "pg";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, queryRows, withViewer, type Db } from "../src/db/client.js";
import { migrate } from "../src/db/migrate.js";
import { runDailyCompute } from "../src/jobs/daily-compute.js";

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)("satır düzeyi güvenlik", () => {
  let pool: pg.Pool;
  let db: Db;
  const id = { ali: randomUUID(), ayse: randomUUID(), can: randomUUID(), mudur: randomUUID(), ik: randomUUID(), ekipA: randomUUID(), ekipB: randomUUID(), dept: randomUUID() };
  const GUN = "2026-11-25";

  const gorulen = (viewer: string, ik = false) =>
    withViewer(db, { employeeId: viewer, ik }, async (v) => ({
      ozet: (await queryRows<{ employee_id: string }>(v, sql`SELECT employee_id FROM daily_summaries ORDER BY employee_id`)).map((r) => r.employee_id),
      olay: (await queryRows<{ employee_id: string }>(v, sql`SELECT DISTINCT employee_id FROM agent_events ORDER BY employee_id`)).map((r) => r.employee_id),
      zaman: (await queryRows<{ employee_id: string }>(v, sql`SELECT DISTINCT employee_id FROM time_entries ORDER BY employee_id`)).map((r) => r.employee_id),
    }));
  const sirala = (...a: string[]) => [...a].sort();

  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: url });
    await admin.connect();
    await admin.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await admin.end();
    await migrate(url!, () => {});
    pool = new pg.Pool({ connectionString: url });
    db = createDb(pool);
    for (const [k, v] of Object.entries(id).filter(([k]) => !["ekipA", "ekipB", "dept"].includes(k))) {
      await pool.query(`INSERT INTO employees (id, crm_personel_id) VALUES ($1, $2)`, [v, k]);
    }
    await pool.query(
      `INSERT INTO org_units (id, ad, tur, ust_birim_id, yonetici_id) VALUES ($1, 'Dept', 'DEPARTMAN', NULL, $4), ($2, 'A', 'EKIP', $1, NULL), ($3, 'B', 'EKIP', $1, NULL)`,
      [id.dept, id.ekipA, id.ekipB, id.mudur],
    );
    await pool.query(
      `INSERT INTO unit_memberships (employee_id, unit_id, baslangic) VALUES ($1, $3, '2026-01-01'), ($2, $3, '2026-01-01'), ($4, $5, '2026-01-01')`,
      [id.ali, id.ayse, id.ekipA, id.can, id.ekipB],
    );
    for (const e of [id.ali, id.ayse, id.can]) {
      await pool.query(`INSERT INTO daily_summaries (employee_id, is_gunu, gun_durumu) VALUES ($1, $2, 'NORMAL')`, [e, GUN]);
      await pool.query(
        `INSERT INTO time_entries (employee_id, is_gunu, baslangic, bitis, kategori) VALUES ($1, $2, '2026-11-25T07:00Z', '2026-11-25T08:00Z', 'GOREVSIZ')`,
        [e, GUN],
      );
      await pool.query(
        `INSERT INTO agent_events (event_uuid, employee_id, device_id, tip, cihaz_zamani) VALUES ($1, $2, $3, 'HEARTBEAT', now())`,
        [randomUUID(), e, randomUUID()],
      );
    }
  });

  afterAll(async () => {
    await pool?.end();
  });

  it("çalışan yalnızca kendi süre verisini, canlı durumda ekibini görür", async () => {
    const g = await gorulen(id.ali);
    expect(g.ozet).toEqual([id.ali]);
    expect(g.zaman).toEqual([id.ali]);
    expect(g.olay).toEqual(sirala(id.ali, id.ayse)); // ekip arkadaşının canlı durumu, süresi değil
  });

  it("başka ekipteki çalışan hiçbir şey görmez", async () => {
    const g = await gorulen(id.can);
    expect(g).toEqual({ ozet: [id.can], olay: [id.can], zaman: [id.can] });
  });

  it("departman müdürü alt ekiplerin hepsini görür", async () => {
    const g = await gorulen(id.mudur);
    expect(g.ozet).toEqual(sirala(id.ali, id.ayse, id.can));
    expect(g.zaman).toEqual(sirala(id.ali, id.ayse, id.can));
  });

  it("İK günlük özetleri görür, dakika düzeyi zaman çizelgesini görmez", async () => {
    const g = await gorulen(id.ik, true);
    expect(g.ozet).toEqual(sirala(id.ali, id.ayse, id.can));
    expect(g.zaman).toEqual([]);
  });

  it("izleyen bildirilmeden kullanıcı rolüyle hiçbir satır dönmez ve yazılamaz", async () => {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL ROLE gtts_kullanici");
      expect((await client.query("SELECT count(*)::int AS n FROM daily_summaries")).rows[0].n).toBe(0);
      await expect(client.query(`DELETE FROM daily_summaries`)).rejects.toThrow(/permission denied/);
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });

  it("hesaplama işi gelecek ayların bölümlerini açar", async () => {
    await runDailyCompute(db, new Date("2027-05-10T12:00:00Z"));
    const { rows } = await pool.query(`SELECT relname FROM pg_class WHERE relname IN ('agent_events_2027_05','agent_events_2027_06','agent_events_2027_07') ORDER BY relname`);
    expect(rows.map((r) => r.relname)).toEqual(["agent_events_2027_05", "agent_events_2027_06", "agent_events_2027_07"]);
  });
});
