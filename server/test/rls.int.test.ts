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
  const gorev = randomUUID();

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
    // Ayşe: raporlu (özel nitelikli, onay bekliyor), sahada ve planında bir görev var.
    await pool.query(`INSERT INTO leave_types (id, ad, birim, bakiyeden_duser, ozel_nitelikli) VALUES (1, 'Yıllık izin', 'GUN', true, false), (2, 'Sağlık raporu', 'GUN', false, true)`);
    await pool.query(
      `INSERT INTO leave_requests (id, employee_id, leave_type_id, baslangic, bitis, durum, talep_eden) VALUES ($1, $2, 2, '2026-11-25T05:00Z', '2026-11-26T05:00Z', 'BEKLIYOR', $2), ($3, $4, 1, '2026-11-25T05:00Z', '2026-11-26T05:00Z', 'ONAYLANDI', $4)`,
      [randomUUID(), id.ayse, randomUUID(), id.can],
    );
    await pool.query(
      `INSERT INTO field_days (id, employee_id, planlanan, crm_musteri_id, not_metni, durum) VALUES ($1, $2, '[2026-11-24T06:00Z,2026-11-24T15:00Z)', 'M-1', 'Kurulum', 'ONAYLANDI')`,
      [randomUUID(), id.ayse],
    );
    await pool.query(`INSERT INTO tasks (id, atanan_id, olusturan_id, baslik) VALUES ($1, $2, $3, 'Teklif hazırla')`, [gorev, id.ayse, id.mudur]);
    const plan = randomUUID();
    await pool.query(`INSERT INTO daily_plans (id, employee_id, is_gunu, plan_notu, plan_zamani) VALUES ($1, $2, $3, 'Müşteri günü', now())`, [plan, id.ayse, GUN]);
    await pool.query(`INSERT INTO daily_plan_items (plan_id, task_id, planli, durum, bloke_nedeni) VALUES ($1, $2, true, 'BLOKE', 'Fiyat bekleniyor')`, [plan, gorev]);
  });

  const gorunum = <T extends Record<string, unknown>>(viewer: string, sorgu: ReturnType<typeof sql>, ik = false) =>
    withViewer(db, { employeeId: viewer, ik }, (v) => queryRows<T>(v, sorgu));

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

  it("İK yalnızca mesai kolonlarını görür; mola, toplantı ve dakika düzeyini görmez", async () => {
    const g = await gorulen(id.ik, true);
    expect(g.ozet).toEqual([]);
    expect(g.zaman).toEqual([]);
    const mesai = await gorunum<{ employee_id: string }>(id.ik, sql`SELECT * FROM mesai_ozetleri ORDER BY employee_id`, true);
    expect(mesai.map((r) => r.employee_id)).toEqual(sirala(id.ali, id.ayse, id.can));
    expect(Object.keys(mesai[0]!)).toContain("net_calisma_sn");
    for (const k of ["mola_sn", "toplanti_sn", "aktif_sn", "aciklanmamis_sn", "gorev_orani"]) expect(Object.keys(mesai[0]!)).not.toContain(k);
    // Ekip arkadaşı mesai toplamlarını da görmez.
    expect((await gorunum<{ employee_id: string }>(id.ali, sql`SELECT employee_id FROM mesai_ozetleri`)).map((r) => r.employee_id)).toEqual([id.ali]);
  });

  it("ekip arkadaşı planı ve görevi süresiz görür; plan tablosunu ve başka ekibi göremez", async () => {
    const kart = await gorunum<Record<string, unknown>>(id.ali, sql`SELECT * FROM plan_kartlari`);
    expect(kart).toHaveLength(1);
    expect(kart[0]).toMatchObject({ employee_id: id.ayse, plan_notu: "Müşteri günü", gorev_basligi: "Teklif hazırla", durum: "BLOKE", bloke_nedeni: "Fiyat bekleniyor", plan_girildi: true });
    expect(Object.keys(kart[0]!).some((k) => k.endsWith("_sn") || k.endsWith("_zamani"))).toBe(false);
    expect(await gorunum(id.ali, sql`SELECT * FROM daily_plans`)).toEqual([]);
    expect(await gorunum(id.ali, sql`SELECT * FROM daily_plan_items`)).toEqual([]);
    expect((await gorunum<{ baslik: string }>(id.ali, sql`SELECT baslik FROM tasks`)).map((r) => r.baslik)).toEqual(["Teklif hazırla"]);
    expect(await gorunum(id.can, sql`SELECT * FROM plan_kartlari`)).toEqual([]);
    expect(await gorunum(id.can, sql`SELECT * FROM tasks`)).toEqual([]);
    expect(await gorunum(id.mudur, sql`SELECT * FROM daily_plan_items`)).toHaveLength(1);
  });

  it("izin türü: ekip yalnızca izinli, yönetici raporu türsüz, İK türüyle görür", async () => {
    const izin = (v: string, ik = false) =>
      gorunum<{ employee_id: string; tur: string | null; durum: string | null; etkin: boolean }>(v, sql`SELECT employee_id, tur, durum, etkin FROM izin_gorunumu WHERE employee_id = ${id.ayse}`, ik);
    expect(await izin(id.ali)).toEqual([{ employee_id: id.ayse, tur: null, durum: null, etkin: true }]);
    expect(await izin(id.mudur)).toEqual([{ employee_id: id.ayse, tur: null, durum: "BEKLIYOR", etkin: true }]);
    expect(await izin(id.ik, true)).toEqual([{ employee_id: id.ayse, tur: "Sağlık raporu", durum: "BEKLIYOR", etkin: true }]);
    expect(await izin(id.can)).toEqual([]);
    // Yönetici olağan izin türünü görür; ekip arkadaşı ve yönetici tabloyu doğrudan okuyamaz.
    expect((await gorunum<{ tur: string }>(id.mudur, sql`SELECT tur FROM izin_gorunumu WHERE employee_id = ${id.can}`))[0]?.tur).toBe("Yıllık izin");
    expect(await gorunum(id.ali, sql`SELECT * FROM leave_requests WHERE employee_id = ${id.ayse}`)).toEqual([]);
    expect(await gorunum(id.mudur, sql`SELECT * FROM leave_requests`)).toEqual([]);
  });

  it("saha: ekip arkadaşı yalnızca sahada olduğunu, yönetici notuyla görür", async () => {
    const saha = (v: string) => gorunum<{ not_metni: string | null; crm_musteri_id: string | null }>(v, sql`SELECT not_metni, crm_musteri_id FROM saha_gorunumu`);
    expect(await saha(id.ali)).toEqual([{ not_metni: null, crm_musteri_id: null }]);
    expect(await saha(id.mudur)).toEqual([{ not_metni: "Kurulum", crm_musteri_id: "M-1" }]);
    expect(await saha(id.can)).toEqual([]);
    expect(await gorunum(id.ali, sql`SELECT * FROM field_days`)).toEqual([]);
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
