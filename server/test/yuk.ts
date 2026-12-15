/**
 * Yük ölçümü: gerçekçi hacimde veriyle sıcak uç noktaların ve arka plan işlerinin süreleri,
 * sonunda toplam süreye göre en pahalı sorgular. Testlerden ayrıdır (CI'da çalışmaz).
 *
 *   YUK_DATABASE_URL=postgres://postgres:gtts@localhost:55433/gtts_yuk pnpm --filter @gtts/server exec tsx test/yuk.ts
 *   Seçenekler: YUK_KISI (varsayılan 300), YUK_GUN (varsayılan 60)
 *
 * Veritabanı sıfırlanır; üretim veritabanını vermeyin.
 */
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import pg from "pg";
import { buildApp } from "../src/app.js";
import { CompanyPool, createDb } from "../src/db/client.js";
import { migrate } from "../src/db/migrate.js";
import { runDailyCompute } from "../src/jobs/daily-compute.js";
import { runHealthChecks } from "../src/jobs/system-health.js";
import { createTestAuth, registerDevice, type RegisteredDevice } from "./helpers/auth.js";
import { openCollection } from "./helpers/toplama.js";

const url = process.env.YUK_DATABASE_URL;
if (!url) {
  console.error("YUK_DATABASE_URL gerekli (ayrı bir veritabanı; sıfırlanır)");
  process.exit(1);
}
const KISI = Number(process.env.YUK_KISI ?? 300);
const GUN = Number(process.env.YUK_GUN ?? 60);

// --- Sorgu süreleri: her pg istemcisinin sorgusu metnine göre toplanır.
const sorgular = new Map<string, { adet: number; toplam: number; en: number }>();
let kayit = false;
const asil = pg.Client.prototype.query;
pg.Client.prototype.query = function (this: pg.Client, ...args: unknown[]) {
  const t0 = performance.now();
  const ilk = args[0] as string | { text?: string };
  const not = () => {
    if (!kayit) return;
    const metin = (typeof ilk === "string" ? ilk : (ilk?.text ?? "?")).replace(/\s+/g, " ").trim().slice(0, 150);
    const ms = performance.now() - t0;
    const s = sorgular.get(metin) ?? { adet: 0, toplam: 0, en: 0 };
    s.adet++;
    s.toplam += ms;
    s.en = Math.max(s.en, ms);
    sorgular.set(metin, s);
  };
  // Havuz sorguları geri çağırma biçimindedir (pg.Pool.query), işlem içindekiler söz (Promise) döner.
  const son = args[args.length - 1];
  if (typeof son === "function") {
    args[args.length - 1] = (...cb: unknown[]) => {
      not();
      return (son as (...a: unknown[]) => unknown)(...cb);
    };
  }
  const r = (asil as (...a: unknown[]) => unknown).apply(this, args);
  if (r && typeof (r as Promise<unknown>).then === "function") (r as Promise<unknown>).then(not, () => {});
  return r;
} as typeof pg.Client.prototype.query;

const sonuclar: { ad: string; adet: number; p50: number; p95: number; en: number }[] = [];

async function olc(ad: string, adet: number, eszamanli: number, is: (i: number) => Promise<void>) {
  const sureler: number[] = [];
  let sira = 0;
  const isci = async () => {
    for (let i = sira++; i < adet; i = sira++) {
      const t0 = performance.now();
      await is(i);
      sureler.push(performance.now() - t0);
    }
  };
  await Promise.all(Array.from({ length: eszamanli }, isci));
  sureler.sort((a, b) => a - b);
  const q = (p: number) => sureler[Math.min(sureler.length - 1, Math.floor(p * sureler.length))]!;
  sonuclar.push({ ad, adet, p50: q(0.5), p95: q(0.95), en: sureler[sureler.length - 1]! });
  console.log(`  ${ad}: p50 ${q(0.5).toFixed(1)} ms, p95 ${q(0.95).toFixed(1)} ms`);
}

async function main() {
  const t = performance.now();
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  await admin.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  await admin.end();
  await migrate(url!, () => {});

  const pool = new CompanyPool({ connectionString: url, max: 10 });
  // Geçmiş aylar için olay bölümleri (canlı sistemde aylık iş açar).
  await pool.query(
    `SELECT gtts_ensure_month_partition((date_trunc('month', now()) - make_interval(months => m))::date)
     FROM generate_series(1, $1::int) AS m`,
    [Math.ceil(GUN / 28) + 1],
  );
  await pool.query(`INSERT INTO offices (id, ad, kod, ag_gecidi_maclari) VALUES (1, 'Merkez', 'MRK', '{aa:bb:cc:dd:ee:ff}')`);
  const ids = Array.from({ length: KISI }, () => randomUUID());
  await pool.query(
    `INSERT INTO employees (id, crm_personel_id, office_id, ad_soyad)
     SELECT id, 'Y-' || lpad(n::text, 4, '0'), 1, 'Yük ' || n FROM unnest($1::uuid[]) WITH ORDINALITY AS u(id, n)`,
    [ids],
  );

  const auth = await createTestAuth();
  const app = await buildApp(createDb(pool), { logger: false }, { userAuth: auth.userAuth, agentAuth: auth.agentAuth });
  const cihazlar: RegisteredDevice[] = [];
  for (let i = 0; i < KISI; i++) cihazlar.push(await registerDevice(app, auth, `Y-${String(i + 1).padStart(4, "0")}`));
  await openCollection(pool, null, 1, 1); // olaylar "şimdi": ölçümün günün saatine bağlı kalmaması için
  console.log(`kurulum: ${KISI} kişi ve cihaz (${((performance.now() - t) / 1000).toFixed(1)} sn)`);

  // Hafta içi her gün 09:00–18:00: oturum, öğle kilidi, boşta kalma ve 5 dakikada bir HEARTBEAT.
  const t1 = performance.now();
  await pool.query(
    `INSERT INTO agent_events (event_uuid, employee_id, device_id, tip, cihaz_zamani, sunucu_zamani, office_id, ag_eslesti)
     SELECT gen_random_uuid(), d.employee_id, d.id, o.tip, z.zaman, z.zaman + interval '3 seconds', 1, true
     FROM devices d
     CROSS JOIN generate_series(current_date - $1::int, current_date, interval '1 day') AS g(gun)
     CROSS JOIN LATERAL (
       VALUES ('LOGON', time '09:00'), ('LOCK', time '12:30'), ('UNLOCK', time '13:30'),
              ('IDLE_START', time '15:00'), ('IDLE_END', time '15:20'), ('LOGOFF', time '18:00')
       UNION ALL SELECT 'HEARTBEAT', time '09:00' + make_interval(mins => 5 * h) FROM generate_series(1, 107) h
     ) AS o(tip, saat)
     CROSS JOIN LATERAL (SELECT (g.gun::date + o.saat) AT TIME ZONE 'Europe/Istanbul' AS zaman) z
     WHERE extract(isodow FROM g.gun) < 6 AND z.zaman <= now() - interval '1 minute'`,
    [GUN],
  );
  await pool.query(`INSERT INTO agent_event_ids (device_id, event_uuid) SELECT device_id, event_uuid FROM agent_events`);
  await pool.query("ANALYZE");
  const { rows: [say] } = await pool.query<{ n: string; boyut: string }>(
    `SELECT count(*)::text AS n, pg_size_pretty(pg_total_relation_size('agent_events') + coalesce((SELECT sum(pg_total_relation_size(inhrelid)) FROM pg_inherits WHERE inhparent = 'agent_events'::regclass), 0)) AS boyut FROM agent_events`,
  );
  console.log(`olaylar: ${say!.n} satır, ${say!.boyut} (${((performance.now() - t1) / 1000).toFixed(1)} sn)`);

  kayit = true;
  const ik = { authorization: `Bearer ${await auth.userToken("Y-0001", { roller: ["IK"] })}` };
  const now = () => new Date().toISOString();

  console.log("ölçüm:");
  // Tek istek gecikmesi (kuyruk yok) ve 20 eşzamanlı istekle verim.
  await olc("olay: tek HEARTBEAT (sıralı)", 100, 1, async (i) => {
    const c = cihazlar[i % KISI]!;
    const r = await app.inject({
      method: "POST", url: "/api/v1/agent/events", headers: c.headers,
      payload: { device_id: c.deviceId, gonderim_zamani: now(), events: [{ event_uuid: randomUUID(), tip: "HEARTBEAT", cihaz_zamani: now() }] },
    });
    if (r.statusCode !== 202) throw new Error(`olay ${r.statusCode} ${r.body}`);
  });
  await olc("olay: tek HEARTBEAT (20 eşzamanlı)", KISI, 20, async (i) => {
    const c = cihazlar[i % KISI]!;
    const r = await app.inject({
      method: "POST", url: "/api/v1/agent/events", headers: c.headers,
      payload: { device_id: c.deviceId, gonderim_zamani: now(), events: [{ event_uuid: randomUUID(), tip: "HEARTBEAT", cihaz_zamani: now() }] },
    });
    if (r.statusCode !== 202) throw new Error(`olay ${r.statusCode} ${r.body}`);
  });
  await olc("olay: boşta dönüşü (IDLE_START + IDLE_END)", KISI, 20, async (i) => {
    const c = cihazlar[i % KISI]!;
    const bas = new Date(Date.now() - 20 * 60_000).toISOString();
    const r = await app.inject({
      method: "POST", url: "/api/v1/agent/events", headers: c.headers,
      payload: {
        device_id: c.deviceId, gonderim_zamani: now(),
        events: [{ event_uuid: randomUUID(), tip: "IDLE_START", cihaz_zamani: bas }, { event_uuid: randomUUID(), tip: "IDLE_END", cihaz_zamani: now() }],
      },
    });
    if (r.statusCode !== 202) throw new Error(`olay ${r.statusCode} ${r.body}`);
  });
  await olc("ajan: GET /agent/config", 100, 10, async (i) => {
    const c = cihazlar[i % KISI]!;
    const r = await app.inject({ method: "GET", url: "/api/v1/agent/config", headers: c.headers });
    if (r.statusCode !== 200) throw new Error(`config ${r.statusCode}`);
  });
  await olc("panel: canlı durum (İK, herkes)", 20, 2, async () => {
    const r = await app.inject({ method: "GET", url: "/api/v1/presence/live", headers: ik });
    if (r.statusCode !== 200) throw new Error(`presence ${r.statusCode} ${r.body}`);
  });
  await olc("iş: sağlık denetimi (dakikada bir)", 5, 1, async () => {
    await runHealthChecks(createDb(pool), { quotaBytes: 1e12 });
  });
  // Ofiste 30 dakikadır olay yok (gece ya da ajanlar kopmuş): kişi başına takvim hesaplanır.
  await olc("iş: sağlık denetimi (ofis sessiz)", 3, 1, async () => {
    await runHealthChecks(createDb(pool), { quotaBytes: 1e12 }, new Date(Date.now() + 30 * 60_000));
  });
  await pool.query("DELETE FROM system_alarms");

  const t2 = performance.now();
  const ilk = await runDailyCompute(createDb(pool));
  const sure = performance.now() - t2;
  sonuclar.push({ ad: `iş: günlük hesap, ${ilk.hesaplanan} kişi-gün`, adet: 1, p50: sure, p95: sure, en: sure });
  console.log(`  günlük hesap: ${ilk.hesaplanan} kişi-gün ${(sure / 1000).toFixed(1)} sn (${(sure / Math.max(1, ilk.hesaplanan)).toFixed(1)} ms/kişi-gün)`);

  const ay = new Date().toISOString().slice(0, 7);
  await olc("panel: özetler (İK, bu ay)", 10, 1, async () => {
    const r = await app.inject({ method: "GET", url: `/api/v1/summaries?from=${ay}-01&to=${new Date().toISOString().slice(0, 10)}`, headers: ik });
    if (r.statusCode !== 200) throw new Error(`summaries ${r.statusCode} ${r.body.slice(0, 200)}`);
  });

  kayit = false;
  console.log("\nuç nokta / iş                                   adet    p50 ms   p95 ms    en ms");
  for (const s of sonuclar) {
    console.log(`${s.ad.padEnd(46)} ${String(s.adet).padStart(5)} ${s.p50.toFixed(1).padStart(9)} ${s.p95.toFixed(1).padStart(8)} ${s.en.toFixed(1).padStart(8)}`);
  }
  console.log("\nen pahalı sorgular (toplam süreye göre)\n   toplam ms    adet   ort ms    en ms  sorgu");
  for (const [metin, s] of [...sorgular].sort((a, b) => b[1].toplam - a[1].toplam).slice(0, 15)) {
    console.log(`${s.toplam.toFixed(0).padStart(12)} ${String(s.adet).padStart(7)} ${(s.toplam / s.adet).toFixed(2).padStart(8)} ${s.en.toFixed(1).padStart(8)}  ${metin}`);
  }
  await app.close();
  await pool.end();
}

main().catch((e: unknown) => {
  console.error(e);
  process.exit(1);
});
