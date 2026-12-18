/**
 * Günlük hesaplama işi. Zaman Servisi sürecinin içinde belirli aralıklarla çalışır; birden çok
 * sunucu örneği varsa PostgreSQL advisory lock ile yalnızca biri işler.
 *
 * 0. agent_events'in bu ay ve sonraki iki ayının bölümlerini açar (yoksa); Türkiye tatil takviminin
 *    bu ve gelecek yılını açar (sabit tatiller hazır gelir); süresi biten
 *    vekaletleri denetim kaydına yazar; ayrılış günü biten ileri tarihli işten çıkarmaları uygular;
 *    ek deposu varsa ek kilitlerini uzatır. Her adım ayrı denenir; biri hata verirse loglanır, iş sürer.
 * 1. Kapanmış son 3 iş gününden özeti olmayanları kuyruğa ekler (olay gelmeyen günler dahil:
 *    izin, tatil ve devamsızlık günleri de özet satırı alır; ayrılan kişinin ayrılış gününe kadarki günleri de).
 * 2. Kuyruktaki kapanmış günleri yeniden hesaplar. Ajan olayları, düzeltmeler ve sınıflandırmalar
 *    ilgili günü kuyruğa yazar; gün henüz kapanmadıysa satır kuyrukta bekler. Hesaplanamayan gün
 *    katlanan beklemeyle yeniden denenir, 10 denemeden sonra yeni girdi gelene kadar atlanır.
 * 3. Bugünün istisnaları ve tatil takvimi hatırlatması için bildirimleri üretir (jobs/notifications);
 *    SMTP tanımlıysa günlük özet e-postalarını gönderir (jobs/email-digest).
 * 4. Dönemi kapanmış zamanlanmış rapor gönderimlerini yapar (jobs/report-delivery).
 * 5. Kapanmış UTC günlerini mühürler, TSA tanımlıysa zaman damgası alır (evidence/seal).
 */
import { sql } from "drizzle-orm";
import type { FastifyBaseLogger } from "fastify";
import { purgeInvites } from "../company-setup.js";
import { queryRows, type Db, forEachCompany } from "../db/client.js";
import { CLOSE_GRACE_MS, recomputeDay } from "../compute/recompute.js";
import { accruals } from "../compute/leave.js";
import { ensureUpcomingCalendars } from "../compute/holidays.js";
import type { ObjectStore } from "../attachments/store.js";
import { extendAttachmentLocks } from "./attachment-retention.js";
import { generateNotifications } from "./notifications.js";
import { sendDigests, type Mailer } from "./email-digest.js";
import { deliverReports, type Sender } from "./report-delivery.js";
import { sealDays, type TsaOptions } from "../evidence/seal.js";
import { finalizeAchievements } from "../achievements.js";
import { matchCoffee, sweepCoffee } from "../coffee.js";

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
  /** Yeni mühürlenen gün ve zaman damgası alınan mühür sayısı. */
  muhur: number;
  damga: number;
  /** Kesinleşen Başarı Puanı günü ve verilen ödül sayısı. */
  basari_gunu: number;
  basari_odulu: number;
  /** Bu tıkta yapılan Kahve Ruleti eşleşmesinin grup sayısı. */
  kahve_grubu: number;
}

export async function runDailyCompute(
  db: Db,
  now = new Date(),
  log?: FastifyBaseLogger,
  store?: ObjectStore | null,
  mailer?: Mailer | null,
  sender?: Sender | null,
  tsa?: TsaOptions | null,
): Promise<RunResult> {
  const pool = db.$client;
  const lockClient = await pool.connect();
  try {
    const { rows } = await lockClient.query<{ ok: boolean }>("SELECT pg_try_advisory_lock($1) AS ok", [LOCK_KEY]);
    if (!rows[0]?.ok) {
      return { calisti: false, kuyruga_eklenen: 0, hesaplanan: 0, hatali: 0, bildirim: 0, eposta: 0, rapor_gonderimi: 0, rapor_hatasi: 0, muhur: 0, damga: 0, basari_gunu: 0, basari_odulu: 0, kahve_grubu: 0 };
    }
    try {
      const results = await forEachCompany(
        db,
        () => runLocked(db, now, log, store ?? null, mailer ?? null, sender ?? null, tsa ?? null),
        (err, sirket) => {
          if (!log) throw err;
          log.error({ err, sirket }, "şirketin günlük işi başarısız");
        },
      );
      return sumResults(results);
    } finally {
      await lockClient.query("SELECT pg_advisory_unlock($1)", [LOCK_KEY]);
    }
  } finally {
    lockClient.release();
  }
}

/** One company's result stays as it is; several are added up. */
function sumResults(results: RunResult[]): RunResult {
  const [first, ...rest] = results;
  if (!first) throw new Error("açık şirket yok");
  const total = { ...first };
  for (const r of rest) {
    for (const k of Object.keys(r) as (keyof RunResult)[]) {
      if (k !== "calisti") total[k] += r[k];
    }
  }
  return total;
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
  tsa: TsaOptions | null,
): Promise<RunResult> {
  const n = now.toISOString();
  const closed = lastClosedDay(n, sql`e.saat_dilimi`);
  // Her adım ayrı denenir: birinin hatası (ör. ek deposuna erişilemedi) hesaplamayı ve öbür adımları durdurmaz.
  const adim = async <T>(ad: string, fn: () => Promise<T>): Promise<T | undefined> => {
    try {
      return await fn();
    } catch (err) {
      log?.error({ err, adim: ad }, "günlük iş adımı başarısız");
      return undefined;
    }
  };

  await adim("bolumler", () => db.execute(sql`
    SELECT gtts_ensure_month_partition((date_trunc('month', ${n}::timestamptz) + make_interval(months => m))::date)
    FROM generate_series(0, ${PARTITION_MONTHS_AHEAD}::int) AS m`));
  await adim("tatil_takvimi", () => ensureUpcomingCalendars(db, now));
  await adim("izin_hak_edisi", () => accrueLeave(db, now));
  await adim("vekalet_suresi", () => closeExpiredDelegations(db, now));
  await adim("planli_ayrilis", () => applyPlannedExits(db, now));
  // EKYP olay kimlikleri yalnızca yeniden denemeleri ayıklamak için tutulur (imza zaten 5 dakikadan eskiyi reddeder).
  await adim("ekyp_temizligi", () => db.execute(sql`DELETE FROM ekyp_hook_events WHERE alinma < ${n}::timestamptz - interval '30 days'`));
  // Task sync events are kept 30 days for troubleshooting (they carry the person's email).
  await adim("esitleme_temizligi", () => db.execute(sql`DELETE FROM task_sync_outbox WHERE olusturma < ${n}::timestamptz - interval '30 days'`));
  // Ofis ağı görülmeleri yalnızca öneri içindir (0036_ofis_agi.sql); 30 günden eskisi tutulmaz.
  await adim("ofis_agi_temizligi", () => db.execute(sql`DELETE FROM office_network_sightings WHERE gun < ${n}::timestamptz::date - 30`));
  if (store) {
    await adim("ek_kilitleri", async () => {
      const kilit = await extendAttachmentLocks(db, store, now, log);
      if (kilit.uzatilan || kilit.hatali) log?.info(kilit, "ek kilitleri uzatıldı");
    });
  }

  // Ayrılan kişinin ayrılış gününe kadarki günleri de özet alır (işten çıkarma o gün içinde yapılınca kişi
  // pasifleşir ama günü kapanınca hesaplanmalıdır).
  const enqueued = await adim("eksik_gunler", () => db.execute(sql`
    INSERT INTO recompute_queue (employee_id, is_gunu)
    SELECT e.id, d::date
    FROM employees e
    CROSS JOIN LATERAL generate_series(${closed} - ${BACKFILL_DAYS - 1}::int, ${closed}, interval '1 day') AS d
    WHERE (e.aktif OR e.ayrilis IS NOT NULL) AND e.imha_zamani IS NULL AND e.calisma_turu = 'TAM_ZAMANLI'
      AND (e.ise_giris IS NULL OR d::date >= e.ise_giris)
      AND (e.ayrilis IS NULL OR d::date <= e.ayrilis)
      AND NOT EXISTS (SELECT 1 FROM daily_summaries s WHERE s.employee_id = e.id AND s.is_gunu = d::date)
    ON CONFLICT DO NOTHING`));

  // Sıra: deneme zamanı gelenler, en eski önce (yeniden denenmeyi bekleyen gün öbürlerini tıkamaz). Deneme
  // zamanı veritabanı saatiyle tutulur. `eklenme` metin olarak okunur: mikrosaniye hassasiyeti Date'e
  // çevrilince kaybolur.
  const due = (await adim("kuyruk", () => queryRows<{ employee_id: string; is_gunu: string; eklenme: string; deneme: number }>(db, sql`
    SELECT q.employee_id, q.is_gunu::text AS is_gunu, q.eklenme::text AS eklenme, q.deneme
    FROM recompute_queue q JOIN employees e ON e.id = q.employee_id
    WHERE q.is_gunu <= ${closed} AND q.deneme < ${MAX_ATTEMPTS} AND q.sonraki_deneme <= clock_timestamp()
    ORDER BY q.sonraki_deneme, q.is_gunu, q.employee_id
    LIMIT ${BATCH}`))) ?? [];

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
      const deneme = row.deneme + 1;
      log?.error({ err, employee_id: row.employee_id, is_gunu: row.is_gunu, deneme }, "gün hesaplanamadı");
      if (deneme >= MAX_ATTEMPTS) {
        log?.error({ employee_id: row.employee_id, is_gunu: row.is_gunu }, `gün ${MAX_ATTEMPTS} denemede hesaplanamadı; yeni girdi gelene kadar atlanıyor`);
      }
      await adim("kuyruk_denemesi", () => db.execute(sql`
        UPDATE recompute_queue
        SET deneme = ${deneme}, son_hata = left(${hataMetni(err)}, 1000),
            sonraki_deneme = clock_timestamp() + make_interval(secs => ${retryDelayMs(deneme) / 1000})
        WHERE employee_id = ${row.employee_id} AND is_gunu = ${row.is_gunu} AND eklenme = ${row.eklenme}::timestamptz`));
    }
  }
  // Başarı Puanı: herkes için kapanmış ve günlük özetleri hesaplanmış günler kesinleşir (src/achievements.ts).
  const basari = await adim("basari_puani", async () => {
    const [r] = await queryRows<{ gun: string | null }>(db, sql`
      SELECT least(
        (SELECT min(${closed}) FROM employees e WHERE e.aktif AND e.imha_zamani IS NULL),
        (SELECT min(q.is_gunu) - 1 FROM recompute_queue q WHERE q.deneme < ${MAX_ATTEMPTS}))::text AS gun`);
    return r?.gun ? finalizeAchievements(db, r.gun) : undefined;
  });
  // Kahve Ruleti: haftanın (İstanbul) eşleşmesi yapılmadıysa yapılır (src/coffee.ts).
  const kahve = await adim("kahve_eslestirme", () => matchCoffee(db, now));
  await adim("kahve_tamamlama", () => sweepCoffee(db, now));
  await adim("eski_davetler", () => purgeInvites(db, now));
  const bildirim = await adim("bildirimler", () =>
    generateNotifications(db, now, (err, employee_id) => log?.error({ err, employee_id }, "bildirimler üretilemedi")),
  );
  const eposta = mailer
    ? await adim("ozet_epostasi", () =>
        sendDigests(db, now, mailer, (err, employee_id) => log?.error({ err, employee_id }, "özet e-postası gönderilemedi")),
      )
    : undefined;
  const rapor = sender
    ? await adim("rapor_gonderimi", () =>
        deliverReports(db, now, sender, (err, subscription_id) => log?.warn({ err, subscription_id }, "rapor gönderilemedi")),
      )
    : undefined;
  const muhur = await adim("muhur", () => sealDays(db, now, tsa, log));
  return {
    calisti: true, kuyruga_eklenen: enqueued?.rowCount ?? 0, hesaplanan, hatali, bildirim: bildirim?.olusan ?? 0,
    eposta: eposta?.gonderilen ?? 0, rapor_gonderimi: rapor?.basarili ?? 0, rapor_hatasi: rapor?.hatali ?? 0,
    muhur: muhur?.muhurlenen ?? 0, damga: muhur?.damgalanan ?? 0, basari_gunu: basari?.gun ?? 0, basari_odulu: basari?.odul ?? 0,
    kahve_grubu: kahve?.grup ?? 0,
  };
}

/** Hatanın kök iletisi (Drizzle sorgu hatası asıl veritabanı hatasını `cause`'da taşır). */
function hataMetni(err: unknown): string {
  const kok = err instanceof Error && err.cause instanceof Error ? err.cause : err;
  return kok instanceof Error ? kok.message : String(kok);
}

/** Bu kadar başarısız denemeden sonra gün atlanır (yeniden kuyruğa yazılınca sayaç sıfırlanır). */
export const MAX_ATTEMPTS = 10;

/** n. başarısız denemeden sonraki bekleme: 1, 2, 4 … dakika, en fazla 6 saat. */
export function retryDelayMs(deneme: number): number {
  return Math.min(60_000 * 2 ** Math.max(0, deneme - 1), 6 * 60 * 60 * 1000);
}

/**
 * İleri tarihli işten çıkarma: ayrılış günü (çalışanın saat dilimiyle iş günü) bitince kişi pasifleşir;
 * ekip üyeliği ayrılış tarihinde kapanır, birim yöneticiliği, ofis müdürlüğü ve vekaletleri biter. Denetim kaydına çıkışı
 * planlayan kişi adına PERSONEL_CIKAR yazılır. Pasifleşen kişi sayısını döndürür.
 */
export async function applyPlannedExits(db: Db, now: Date): Promise<number> {
  const n = now.toISOString();
  const res = await db.execute(sql`
    WITH biten AS (
      UPDATE employees e SET aktif = false, sirket_yoneticisi = false
      WHERE e.aktif AND e.ayrilis IS NOT NULL
        AND e.ayrilis < ((${n}::timestamptz AT TIME ZONE e.saat_dilimi) - interval '5 hours')::date
      RETURNING e.id, e.ayrilis
    ), uyelik AS (
      UPDATE unit_memberships m SET bitis = greatest(b.ayrilis + 1, m.baslangic + 1)
      FROM biten b WHERE m.employee_id = b.id AND m.bitis IS NULL
    ), ofis AS (
      UPDATE offices o SET mudur_id = NULL FROM biten b WHERE o.mudur_id = b.id
    ), birim AS (
      -- Panel, çıkışı planlanmış kişiyi yönetici yaptırmaz; CRM eşitlemesi yaptırabilir. Ayrılan kişi onay
      -- zincirini tıkamasın: yöneticisiz birimin onayları ve bildirimleri üst birimin yöneticisine gider.
      UPDATE org_units u SET yonetici_id = NULL FROM biten b WHERE u.yonetici_id = b.id
    ), vekalet AS (
      UPDATE delegations d SET iptal_zamani = ${n}::timestamptz FROM biten b
      WHERE (d.veren_id = b.id OR d.vekil_id = b.id) AND d.iptal_zamani IS NULL AND d.bitis > ${n}::timestamptz
    )
    INSERT INTO audit_log (yapan, islem, hedef, ayrinti)
    SELECT coalesce(p.yapan, b.id), 'PERSONEL_CIKAR', 'employee:' || b.id,
           jsonb_build_object('ayrilis', b.ayrilis, 'gerekce', p.ayrinti -> 'gerekce', 'planli', true)
    FROM biten b
    LEFT JOIN LATERAL (
      SELECT a.yapan, a.ayrinti FROM audit_log a
      WHERE a.islem = 'PERSONEL_CIKIS_PLANI' AND a.hedef = 'employee:' || b.id ORDER BY a.id DESC LIMIT 1
    ) p ON true`);
  return res.rowCount ?? 0;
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
 * satırı (yoksa) yazılır. İlk çalıştırmada işe girişten bugüne bütün yıllar oluşur. Serbest uzmanın
 * izin hakkı yoktur (iş sözleşmesi değil, hizmet sözleşmesi).
 */
async function accrueLeave(db: Db, now: Date): Promise<void> {
  const people = await queryRows<{ id: string; ise_giris: string; dogum_tarihi: string | null; ayrilis: string | null; saat_dilimi: string }>(
    db,
    // Serbest dönemden tam zamanlıya geçende kıdem geçiş gününden sayılır (izin_kidem_baslangic).
    sql`SELECT id, coalesce(izin_kidem_baslangic, ise_giris)::text AS ise_giris, dogum_tarihi::text, ayrilis::text, saat_dilimi FROM employees
        WHERE ulke = 'TR' AND coalesce(izin_kidem_baslangic, ise_giris) IS NOT NULL AND calisma_turu = 'TAM_ZAMANLI'`,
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
  tsa?: TsaOptions | null,
): () => Promise<void> {
  let running: Promise<unknown> | null = null;
  const tick = () => {
    if (running) return;
    running = runDailyCompute(db, new Date(), log, store, mailer, sender, tsa)
      .then((r) => {
        if (r.kuyruga_eklenen || r.hesaplanan || r.hatali || r.bildirim || r.eposta || r.rapor_gonderimi || r.rapor_hatasi || r.muhur || r.damga || r.basari_gunu || r.kahve_grubu) {
          log.info(r, "günlük hesaplama");
        }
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
