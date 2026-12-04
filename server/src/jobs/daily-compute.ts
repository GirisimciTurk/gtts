/**
 * Günlük hesaplama işi. Zaman Servisi sürecinin içinde belirli aralıklarla çalışır; birden çok
 * sunucu örneği varsa PostgreSQL advisory lock ile yalnızca biri işler.
 *
 * 0. agent_events'in bu ay ve sonraki iki ayının bölümlerini açar (yoksa); Türkiye tatil takviminin
 *    bu ve gelecek yılını açar (sabit tatiller hazır gelir); süresi biten
 *    vekaletleri denetim kaydına yazar; ek deposu varsa ek kilitlerini uzatır.
 * 1. Kapanmış son 3 iş gününden özeti olmayanları kuyruğa ekler (olay gelmeyen günler dahil:
 *    izin, tatil ve devamsızlık günleri de özet satırı alır).
 * 2. Kuyruktaki kapanmış günleri yeniden hesaplar. Ajan olayları, düzeltmeler ve sınıflandırmalar
 *    ilgili günü kuyruğa yazar; gün henüz kapanmadıysa satır kuyrukta bekler.
 * 3. Bugünün istisnaları ve tatil takvimi hatırlatması için bildirimleri üretir (jobs/notifications);
 *    SMTP tanımlıysa günlük özet e-postalarını gönderir (jobs/email-digest).
 * 4. Dönemi kapanmış zamanlanmış rapor gönderimlerini yapar (jobs/report-delivery).
 */
import { sql } from "drizzle-orm";
import type { FastifyBaseLogger } from "fastify";
import { queryRows, type Db } from "../db/client.js";
import { CLOSE_GRACE_MS, recomputeDay } from "../compute/recompute.js";
import { accruals } from "../compute/leave.js";
import { ensureUpcomingCalendars } from "../compute/holidays.js";
import type { ObjectStore } from "../attachments/store.js";
import { extendAttachmentLocks } from "./attachment-retention.js";
import { generateNotifications } from "./notifications.js";
import { sendDigests, type Mailer } from "./email-digest.js";
import { deliverReports, type Sender } from "./report-delivery.js";

/** Advisory lock anahtarı ("GTTS" + iş no). */
const LOCK_KEY = 0x47545453_01;
const BATCH = 200;
const BACKFILL_DAYS = 3;

/** Bir çalışanın kapanmış son iş günü: yerel saat − (05:00 + bekleme payı) tarihinin bir gün öncesi. */
export const lastClosedDay = (now: string, tz: ReturnType<typeof sql>) =>
  sql`(((${now}::timestamptz AT TIME ZONE ${tz}) - interval '5 hours' - make_interval(secs => ${CLOSE_GRACE_MS / 1000}))::date - 1)`;

export interface RunResult {
  calisti: boolean;
  kuyruga_eklenen: number;
  hesaplanan: number;
  hatali: number;
  /** Yeni bildirim sayısı. */
  bildirim: number;
  /** Gönderilen özet e-postası sayısı. */
  eposta: number;
  /** Başarılı ve başarısız rapor gönderimi. */
  rapor_gonderimi: number;
  rapor_hatasi: number;
}

export async function runDailyCompute(
  db: Db,
  now = new Date(),
  log?: FastifyBaseLogger,
  store?: ObjectStore | null,
  mailer?: Mailer | null,
  sender?: Sender | null,
): Promise<RunResult> {
  const pool = db.$client;
  const lockClient = await pool.connect();
  try {
    const { rows } = await lockClient.query<{ ok: boolean }>("SELECT pg_try_advisory_lock($1) AS ok", [LOCK_KEY]);
    if (!rows[0]?.ok) return { calisti: false, kuyruga_eklenen: 0, hesaplanan: 0, hatali: 0, bildirim: 0, eposta: 0, rapor_gonderimi: 0, rapor_hatasi: 0 };
    try {
      return await runLocked(db, now, log, store ?? null, mailer ?? null, sender ?? null);
    } finally {
      await lockClient.query("SELECT pg_advisory_unlock($1)", [LOCK_KEY]);
    }
  } finally {
    lockClient.release();
  }
}

/** agent_events için bu ay ve sonraki iki ayın bölümleri (fonksiyon tablo sahibi yetkisiyle çalışır). */
export const PARTITION_MONTHS_AHEAD = 2;

async function runLocked(
  db: Db,
  now: Date,
  log: FastifyBaseLogger | undefined,
  store: ObjectStore | null,
  mailer: Mailer | null,
  sender: Sender | null,
): Promise<RunResult> {
  const n = now.toISOString();
  await db.execute(sql`
    SELECT gtts_ensure_month_partition((date_trunc('month', ${n}::timestamptz) + make_interval(months => m))::date)
    FROM generate_series(0, ${PARTITION_MONTHS_AHEAD}::int) AS m`);
  const closed = lastClosedDay(n, sql`e.saat_dilimi`);

  await ensureUpcomingCalendars(db, now);
  await accrueLeave(db, now);
  await closeExpiredDelegations(db, now);
  // EKYP olay kimlikleri yalnızca yeniden denemeleri ayıklamak için tutulur (imza zaten 5 dakikadan eskiyi reddeder).
  await db.execute(sql`DELETE FROM ekyp_hook_events WHERE alinma < ${now.toISOString()}::timestamptz - interval '30 days'`);
  // Ofis ağı görülmeleri yalnızca öneri içindir (0036_ofis_agi.sql); 30 günden eskisi tutulmaz.
  await db.execute(sql`DELETE FROM office_network_sightings WHERE gun < ${n}::timestamptz::date - 30`);
  if (store) {
    const kilit = await extendAttachmentLocks(db, store, now, log);
    if (kilit.uzatilan || kilit.hatali) log?.info(kilit, "ek kilitleri uzatıldı");
  }

  const enqueued = await db.execute(sql`
    INSERT INTO recompute_queue (employee_id, is_gunu)
    SELECT e.id, d::date
    FROM employees e
    CROSS JOIN LATERAL generate_series(${closed} - ${BACKFILL_DAYS - 1}::int, ${closed}, interval '1 day') AS d
    WHERE e.aktif
      AND (e.ise_giris IS NULL OR d::date >= e.ise_giris)
      AND (e.ayrilis IS NULL OR d::date <= e.ayrilis)
      AND NOT EXISTS (SELECT 1 FROM daily_summaries s WHERE s.employee_id = e.id AND s.is_gunu = d::date)
    ON CONFLICT DO NOTHING`);

  // `eklenme` metin olarak okunur: mikrosaniye hassasiyeti Date'e çevrilince kaybolur.
  const due = await queryRows<{ employee_id: string; is_gunu: string; eklenme: string }>(db, sql`
    SELECT q.employee_id, q.is_gunu::text AS is_gunu, q.eklenme::text AS eklenme
    FROM recompute_queue q JOIN employees e ON e.id = q.employee_id
    WHERE q.is_gunu <= ${closed}
    ORDER BY q.is_gunu, q.employee_id
    LIMIT ${BATCH}`);

  let hesaplanan = 0;
  let hatali = 0;
  for (const row of due) {
    try {
      await recomputeDay(db, row.employee_id, row.is_gunu, now);
      // İşlenirken yeni bir değişiklik geldiyse `eklenme` değişmiştir; satır bir sonraki turda yeniden işlenir.
      await db.execute(sql`
        DELETE FROM recompute_queue
        WHERE employee_id = ${row.employee_id} AND is_gunu = ${row.is_gunu} AND eklenme = ${row.eklenme}::timestamptz`);
      hesaplanan++;
    } catch (err) {
      hatali++;
      log?.error({ err, employee_id: row.employee_id, is_gunu: row.is_gunu }, "gün hesaplanamadı");
    }
  }
  const bildirim = await generateNotifications(db, now, (err, employee_id) =>
    log?.error({ err, employee_id }, "bildirimler üretilemedi"),
  );
  const eposta = mailer
    ? await sendDigests(db, now, mailer, (err, employee_id) => log?.error({ err, employee_id }, "özet e-postası gönderilemedi"))
    : { gonderilen: 0 };
  const rapor = sender
    ? await deliverReports(db, now, sender, (err, subscription_id) => log?.warn({ err, subscription_id }, "rapor gönderilemedi"))
    : { basarili: 0, hatali: 0 };
  return {
    calisti: true, kuyruga_eklenen: enqueued.rowCount ?? 0, hesaplanan, hatali, bildirim: bildirim.olusan, eposta: eposta.gonderilen,
    rapor_gonderimi: rapor.basarili, rapor_hatasi: rapor.hatali,
  };
}

/** Süresi biten vekaletler: "kendiliğinden sona erer ve denetim kaydına yazılır" (yapan: vekalet veren). */
async function closeExpiredDelegations(db: Db, now: Date): Promise<void> {
  await db.execute(sql`
    WITH biten AS (
      UPDATE delegations SET sona_erme_kaydedildi = true
      WHERE bitis <= ${now.toISOString()}::timestamptz AND iptal_zamani IS NULL AND NOT sona_erme_kaydedildi
      RETURNING id, veren_id, vekil_id, crm_vekalet_id, bitis
    )
    INSERT INTO audit_log (yapan, islem, hedef, ayrinti)
    SELECT veren_id, 'VEKALET_SONA_ERDI', 'delegation:' || id,
           jsonb_build_object('vekil_id', vekil_id, 'crm_vekalet_id', crm_vekalet_id, 'bitis', bitis)
    FROM biten`);
}

/**
 * Yıllık izin hak edişleri: Türkiye'deki aktif çalışanların dolmuş her kıdem yılı için bir HAK_EDIS
 * satırı (yoksa) yazılır. İlk çalıştırmada işe girişten bugüne bütün yıllar oluşur.
 */
async function accrueLeave(db: Db, now: Date): Promise<void> {
  const people = await queryRows<{ id: string; ise_giris: string; dogum_tarihi: string | null; ayrilis: string | null; saat_dilimi: string }>(
    db,
    sql`SELECT id, ise_giris::text, dogum_tarihi::text, ayrilis::text, saat_dilimi FROM employees
        WHERE ulke = 'TR' AND ise_giris IS NOT NULL`,
  );
  for (const p of people) {
    for (const a of accruals(p.ise_giris, p.dogum_tarihi, localDate(now, p.saat_dilimi), p.ayrilis)) {
      await db.execute(sql`
        INSERT INTO leave_balances (employee_id, hareket, gun, hak_edis_yili, gerekce, zaman)
        VALUES (${p.id}, 'HAK_EDIS', ${a.gun}, ${a.yil}, ${`${a.yil}. kıdem yılı (İş Kanunu m.53)`}, ${a.tarih}::date)
        ON CONFLICT (employee_id, hak_edis_yili) WHERE hareket = 'HAK_EDIS' DO NOTHING`);
    }
  }
}

function localDate(now: Date, tz: string): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: tz }).format(now);
}

/** İşi belirli aralıklarla çalıştırır; döndürülen fonksiyon zamanlayıcıyı durdurur. */
export function scheduleDailyCompute(
  db: Db,
  intervalMs: number,
  log: FastifyBaseLogger,
  store?: ObjectStore | null,
  mailer?: Mailer | null,
  sender?: Sender | null,
): () => Promise<void> {
  let running: Promise<unknown> | null = null;
  const tick = () => {
    if (running) return;
    running = runDailyCompute(db, new Date(), log, store, mailer, sender)
      .then((r) => {
        if (r.kuyruga_eklenen || r.hesaplanan || r.hatali || r.bildirim || r.eposta || r.rapor_gonderimi || r.rapor_hatasi) log.info(r, "günlük hesaplama");
      })
      .catch((err: unknown) => log.error({ err }, "günlük hesaplama işi başarısız"))
      .finally(() => {
        running = null;
      });
  };
  const first = setTimeout(tick, 10_000);
  const timer = setInterval(tick, intervalMs);
  return async () => {
    clearTimeout(first);
    clearInterval(timer);
    await running;
  };
}
