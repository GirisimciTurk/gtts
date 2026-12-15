/**
 * Sistem sağlığı işi (şartname v2 → Operasyon). Dakikada bir koşar; birden çok sunucu örneğinde
 * PostgreSQL advisory lock ile yalnızca biri işler.
 *
 * - Ofis alarmı: bir ofiste mesai içinde, aktif olması beklenen en az bir çalışan varken 15 dakika boyunca
 *   o ofisin çalışanlarından hiç ajan olayı gelmezse OFIS_SESSIZ açılır; olay gelince ya da kimse
 *   beklenmeyince (mesai bitti, öğle arası, izin, saha) kapanır. Hafta sonu ve tatilde kimse beklenmez.
 *   "Beklenen" çalışan: bütün son 15 dakika boyunca mesaisi süren, izinli, raporlu, tatilde, sahada ya da
 *   ofisin öğle arasında olmayan aktif çalışan. Yalnızca OFIS türündeki ofisler izlenir.
 * - Depo uyarısı: ek deposunun kullanımı ayrılan alanın %80'ini geçince DEPO_DOLULUK açılır, %75'in
 *   altına inince kapanır (eşikte gidip gelen alarm yağmuru olmasın).
 * - Yedek alarmı (yedek bekleniyorsa): son başarılı yedek 26 saatten eskiyse ya da son yedek denemesi
 *   başarısızsa YEDEK açılır; başarılı yedekle kapanır. Hiç yedek yoksa sunucu açıldıktan 2 saat sonra açılır
 *   (yeni kurulumda ilk yedek alınırken alarm gitmesin).
 *
 * Alarm açılınca ve kapanınca, SMTP ve ALARM_EMAIL tanımlıysa e-posta gider. Alarmlar kişi verisi
 * taşımaz: ofis kodu ve sayılar.
 */
import { sql } from "drizzle-orm";
import { purgeOldErrors } from "../error-log.js";
import type { FastifyBaseLogger } from "fastify";
import { queryRows, type Db, forEachCompany } from "../db/client.js";
import { HOME_COMPANY } from "../db/company.js";
import { loadDayCalendars, loadEmployees } from "../compute/recompute.js";
import { subtract } from "../compute/intervals.js";
import { businessDayOf, businessDayWindow, localRange, type Interval } from "../compute/tz.js";
import type { Mailer } from "./email-digest.js";
import type { Pingable } from "../attachments/scanner.js";

/** Advisory lock anahtarı ("GTTS" + iş no). */
const LOCK_KEY = 0x47545453_02;
export const OFFICE_SILENCE_MS = 15 * 60 * 1000;
export const STORAGE_ALARM_RATIO = 0.8;
export const STORAGE_CLEAR_RATIO = 0.75;
const CLOSED_RETENTION_DAYS = 365;

export const BACKUP_MAX_AGE_MS = 26 * 3600 * 1000;
const FIRST_BACKUP_GRACE_MS = 2 * 3600 * 1000;

/** Virüs tarayıcısı bu kadar süredir yanıt vermiyorsa alarm (açılışta imza yüklemesi ~1 dk sürer). */
export const SCANNER_DOWN_MS = 5 * 60 * 1000;

export type AlarmType = "OFIS_SESSIZ" | "DEPO_DOLULUK" | "YEDEK" | "VIRUS_TARAYICI";
type Detail = Record<string, string | number | null>;

export interface HealthOptions {
  /** Ek deposuna ayrılan alan (bayt). */
  quotaBytes: number;
  mailer?: Mailer | null;
  /** Alarm e-postalarının alıcıları (sistem yöneticisi). */
  recipients?: readonly string[];
  /** Günlük yedek bekleniyor mu (yedek servisi kurulu); verilirse sunucunun açılış zamanı. */
  backupExpectedSince?: Date | null;
  /** Ek yüklemelerini tarayan ClamAV; verilirse her çalışmada yoklanır. */
  scanner?: ScannerWatch | null;
}

/**
 * Virüs tarayıcısının izlenmesi. Tarayıcı yanıt vermezse ek yüklemeleri reddedilir (kapalı başarısızlık);
 * kapsayıcı ayakta görünse de clamd ölmüş olabilir (ör. imza güncellemesinde bellek sınırı).
 */
export class ScannerWatch {
  private sonYanit: Date;
  /** `baslangic`: sunucunun açılışı; tarayıcı o andan beri hiç yanıt vermediyse süre oradan sayılır. */
  constructor(
    private readonly scanner: Pingable,
    baslangic: Date,
  ) {
    this.sonYanit = baslangic;
  }

  async yokla(now: Date): Promise<{ yanit: true } | { yanit: false; sonYanit: Date; hata: string }> {
    try {
      await this.scanner.ping();
      this.sonYanit = now;
      return { yanit: true };
    } catch (err) {
      return { yanit: false, sonYanit: this.sonYanit, hata: err instanceof Error ? err.message : String(err) };
    }
  }
}

/** Son yedek durumu (sağlık işi ve GET /admin/health). */
export async function backupStatus(db: Db): Promise<{ son_basarili: Date | null; son_deneme: Date | null; son_durum: string | null; son_hata: string | null }> {
  const [r] = await queryRows<{ son_basarili: Date | null; son_deneme: Date | null; son_durum: string | null; son_hata: string | null }>(
    db,
    sql`SELECT (SELECT max(bitis) FROM backup_runs WHERE durum = 'BASARILI') AS son_basarili,
               s.bitis AS son_deneme, s.durum AS son_durum, s.hata AS son_hata
        FROM (SELECT 1) x LEFT JOIN LATERAL (SELECT bitis, durum, hata FROM backup_runs ORDER BY bitis DESC, id DESC LIMIT 1) s ON true`,
  );
  return r!;
}

export interface HealthRunResult {
  calisti: boolean;
  acilan: { tur: AlarmType; hedef: string }[];
  kapanan: { tur: AlarmType; hedef: string }[];
}

/**
 * Ofisin şu an sessiz olup olmadığı: beklenen çalışan sayısı ve son 15 dakikadaki olay sayısı. Kayıtlı
 * (etkin, silinmemiş) bilgisayarı olmayan çalışan beklenmez: olay gönderemez, eksikliği ağ kesintisi
 * değil kurulum eksiğidir ve kurulum hazırlık listesinde görünür.
 */
export async function officeSilence(db: Db, now: Date): Promise<Map<string, Detail>> {
  const people = await queryRows<{ id: string; kod: string }>(
    db,
    sql`SELECT e.id, o.kod FROM employees e JOIN offices o ON o.id = e.office_id
        WHERE o.tur = 'OFIS' AND o.kod IS NOT NULL AND e.aktif
          AND EXISTS (SELECT 1 FROM devices d WHERE d.employee_id = e.id AND d.aktif AND d.silinme_zamani IS NULL)
          AND (e.ayrilis IS NULL OR e.ayrilis >= (${now.toISOString()}::timestamptz AT TIME ZONE e.saat_dilimi)::date)
          AND (e.ise_giris IS NULL OR e.ise_giris <= (${now.toISOString()}::timestamptz AT TIME ZONE e.saat_dilimi)::date)`,
  );
  const from = new Date(now.getTime() - OFFICE_SILENCE_MS);
  const members = new Map<string, string[]>();
  for (const p of people) members.set(p.kod, [...(members.get(p.kod) ?? []), p.id]);
  // Önce ofisin son 15 dakikadaki olayları (tek sorgu); olay varsa ofis sessiz değildir ve kimin
  // çalışıyor olması gerektiği (kişi başına takvim, dakikada bir) hiç hesaplanmaz.
  const silent = new Map<string, Detail>();
  for (const [kod, ids] of members) {
    const [r] = await queryRows<{ son: number; son_olay: string | null }>(
      db,
      sql`SELECT count(*) FILTER (WHERE sunucu_zamani >= ${from.toISOString()}::timestamptz)::int AS son,
                 max(sunucu_zamani)::text AS son_olay
          FROM agent_events
          WHERE employee_id = ANY(${`{${ids.join(",")}}`}::uuid[])
            AND sunucu_zamani >= ${now.toISOString()}::timestamptz - interval '24 hours'
            AND sunucu_zamani <= ${now.toISOString()}::timestamptz`,
    );
    if (r && r.son > 0) continue;
    const beklenen = await expectedCount(db, ids, from, now);
    if (beklenen > 0) {
      silent.set(kod, { beklenen_calisan: beklenen, son_olay: r?.son_olay ? new Date(r.son_olay).toISOString() : null });
    }
  }
  return silent;
}

/**
 * [from, now] aralığının tamamında ofiste çalışıyor olması gereken kişi sayısı. Ofis sessizken (gece,
 * hafta sonu) her dakika çalışır: kişiler ve takvimleri kişi sayısından bağımsız beş sorguyla okunur.
 */
async function expectedCount(db: Db, employeeIds: readonly string[], from: Date, now: Date): Promise<number> {
  const reqs = (await loadEmployees(db, employeeIds)).map((emp) => {
    const isGunu = businessDayOf(now, emp.saatDilimi);
    return { emp, isGunu, window: businessDayWindow(isGunu, emp.saatDilimi) };
  });
  const calendars = await loadDayCalendars(db, reqs);
  let n = 0;
  for (const { emp, isGunu } of reqs) {
    const { calendar, fieldIntervals } = calendars.get(emp.id)!;
    if (!calendar.mesai) continue;
    const minus: Interval[] = [...calendar.calisilmayan, ...fieldIntervals];
    if (emp.ogleBaslangic && emp.ogleBitis) {
      minus.push(localRange(isGunu, emp.ogleBaslangic, emp.ogleBitis, emp.ofisSaatDilimi ?? emp.saatDilimi));
    }
    if (subtract(calendar.mesai, minus).some((i) => i.baslangic <= from && i.bitis >= now)) n++;
  }
  return n;
}

/** Ek deposunda kullanılan alan: imha edilmemiş eklerin boyutu. */
export async function storageUsage(db: Db): Promise<number> {
  const [r] = await queryRows<{ bayt: string }>(
    db,
    sql`SELECT coalesce(sum(boyut_bayt), 0)::text AS bayt FROM attachments WHERE durum <> 'IMHA'`,
  );
  return Number(r?.bayt ?? 0);
}

/** All companies together: the disk is shared. */
export async function totalStorageUsage(db: Db): Promise<number> {
  const [r] = await queryRows<{ bayt: string }>(db, sql`SELECT gtts_depo_kullanimi()::text AS bayt`);
  return Number(r?.bayt ?? 0);
}

export async function runHealthChecks(db: Db, opts: HealthOptions, now = new Date(), log?: FastifyBaseLogger): Promise<HealthRunResult> {
  const pool = db.$client;
  const lockClient = await pool.connect();
  try {
    const { rows } = await lockClient.query<{ ok: boolean }>("SELECT pg_try_advisory_lock($1) AS ok", [LOCK_KEY]);
    if (!rows[0]?.ok) return { calisti: false, acilan: [], kapanan: [] };
    try {
      // Storage, scanner and backup belong to the server: checked once, in the first company. The alarm emails go to
      // whoever runs the server, so another company's silent office is only shown in that company's panel.
      const temizle = now.getTime() - lastErrorPurge >= 3_600_000;
      if (temizle) lastErrorPurge = now.getTime();
      const results = await forEachCompany(
        db,
        (sirket) => runLocked(db, sirket === HOME_COMPANY ? opts : { quotaBytes: 0 }, now, log, { sunucu: sirket === HOME_COMPANY, temizle }),
        (err, sirket) => {
          if (!log) throw err;
          log.error({ err, sirket }, "şirketin sağlık denetimi başarısız");
        },
      );
      return { calisti: true, acilan: results.flatMap((r) => r.acilan), kapanan: results.flatMap((r) => r.kapanan) };
    } finally {
      await lockClient.query("SELECT pg_advisory_unlock($1)", [LOCK_KEY]);
    }
  } finally {
    lockClient.release();
  }
}

interface OpenAlarm {
  id: string;
  tur: AlarmType;
  hedef: string;
}

/** Hata kaydı temizliği en fazla saatte bir (90 günden eski kayıtlar). */
let lastErrorPurge = 0;

async function runLocked(db: Db, opts: HealthOptions, now: Date, log: FastifyBaseLogger | undefined, kapsam: { sunucu: boolean; temizle: boolean }): Promise<HealthRunResult> {
  if (kapsam.temizle) await purgeOldErrors(db, now);
  const open = await queryRows<OpenAlarm>(db, sql`SELECT id::text, tur, hedef FROM system_alarms WHERE bitis IS NULL`);
  const isOpen = (tur: AlarmType, hedef: string) => open.some((a) => a.tur === tur && a.hedef === hedef);

  const desired = new Map<string, { tur: AlarmType; hedef: string; ayrinti: Detail }>();
  for (const [kod, ayrinti] of await officeSilence(db, now)) {
    desired.set(`OFIS_SESSIZ|${kod}`, { tur: "OFIS_SESSIZ", hedef: kod, ayrinti });
  }
  const used = kapsam.sunucu ? await totalStorageUsage(db) : 0;
  const oran = opts.quotaBytes > 0 ? used / opts.quotaBytes : 0;
  const esik = isOpen("DEPO_DOLULUK", "ekler") ? STORAGE_CLEAR_RATIO : STORAGE_ALARM_RATIO;
  if (oran >= esik) {
    desired.set("DEPO_DOLULUK|ekler", {
      tur: "DEPO_DOLULUK",
      hedef: "ekler",
      ayrinti: { kullanilan_bayt: used, kota_bayt: opts.quotaBytes, oran: Math.round(oran * 1000) / 1000 },
    });
  }

  if (opts.scanner) {
    const s = await opts.scanner.yokla(now);
    if (!s.yanit && (isOpen("VIRUS_TARAYICI", "clamav") || now.getTime() - s.sonYanit.getTime() >= SCANNER_DOWN_MS)) {
      desired.set("VIRUS_TARAYICI|clamav", {
        tur: "VIRUS_TARAYICI",
        hedef: "clamav",
        ayrinti: { son_yanit: s.sonYanit.toISOString(), hata: s.hata.slice(0, 300) },
      });
    }
  }

  if (opts.backupExpectedSince) {
    const b = await backupStatus(db);
    const late = b.son_basarili
      ? now.getTime() - new Date(b.son_basarili).getTime() > BACKUP_MAX_AGE_MS
      : now.getTime() - opts.backupExpectedSince.getTime() > FIRST_BACKUP_GRACE_MS;
    if (late || b.son_durum === "HATALI") {
      desired.set("YEDEK|gunluk", {
        tur: "YEDEK",
        hedef: "gunluk",
        ayrinti: {
          son_basarili: b.son_basarili ? new Date(b.son_basarili).toISOString() : null,
          son_durum: b.son_durum,
          hata: b.son_durum === "HATALI" ? (b.son_hata ?? "").slice(0, 300) : null,
        },
      });
    }
  }

  const result: HealthRunResult = { calisti: true, acilan: [], kapanan: [] };
  for (const a of desired.values()) {
    if (isOpen(a.tur, a.hedef)) continue;
    const inserted = await queryRows<{ id: string }>(
      db,
      sql`INSERT INTO system_alarms (tur, hedef, baslangic, ayrinti)
          VALUES (${a.tur}, ${a.hedef}, ${now.toISOString()}::timestamptz, ${JSON.stringify(a.ayrinti)}::jsonb)
          ON CONFLICT (sirket_id, tur, hedef) WHERE bitis IS NULL DO NOTHING
          RETURNING id::text`,
    );
    if (!inserted.length) continue;
    result.acilan.push({ tur: a.tur, hedef: a.hedef });
    log?.warn({ tur: a.tur, hedef: a.hedef, ...a.ayrinti }, "sistem alarmı açıldı");
    await notify(opts, log, alarmMail(a.tur, a.hedef, a.ayrinti, true, now));
  }
  for (const a of open) {
    if (desired.has(`${a.tur}|${a.hedef}`)) continue;
    await db.execute(sql`UPDATE system_alarms SET bitis = ${now.toISOString()}::timestamptz WHERE id = ${a.id} AND bitis IS NULL`);
    result.kapanan.push({ tur: a.tur, hedef: a.hedef });
    log?.info({ tur: a.tur, hedef: a.hedef }, "sistem alarmı kapandı");
    await notify(opts, log, alarmMail(a.tur, a.hedef, {}, false, now));
  }
  await db.execute(sql`
    DELETE FROM system_alarms
    WHERE bitis < ${now.toISOString()}::timestamptz - make_interval(days => ${CLOSED_RETENTION_DAYS})`);
  return result;
}

async function notify(opts: HealthOptions, log: FastifyBaseLogger | undefined, m: { subject: string; text: string }) {
  if (!opts.mailer || !opts.recipients?.length) return;
  for (const to of opts.recipients) {
    try {
      await opts.mailer.send({ to, subject: m.subject, text: m.text, html: `<p>${escapeHtml(m.text).replace(/\n/g, "<br>")}</p>` });
    } catch (err) {
      log?.error({ err }, "alarm e-postası gönderilemedi");
    }
  }
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

export function alarmMail(tur: AlarmType, hedef: string, ayrinti: Detail, acildi: boolean, now: Date): { subject: string; text: string } {
  const zaman = now.toISOString();
  if (tur === "OFIS_SESSIZ") {
    return acildi
      ? {
          subject: `SyncHUB alarmı: ${hedef} ofisinden 15 dakikadır olay gelmiyor`,
          text: `${hedef} ofisinde mesai içinde ${ayrinti.beklenen_calisan ?? "?"} çalışan bekleniyor, ancak 15 dakikadır hiçbir ajandan olay gelmedi.\nSon olay: ${ayrinti.son_olay ?? "son 24 saatte yok"}\nOfisin ağ bağlantısını ve Zaman Servisine erişimi kontrol edin.\n\nAlarm zamanı: ${zaman}`,
        }
      : { subject: `SyncHUB alarmı kapandı: ${hedef} ofisi`, text: `${hedef} ofisi için açılan sessizlik alarmı kapandı.\n\nZaman: ${zaman}` };
  }
  if (tur === "VIRUS_TARAYICI") {
    return acildi
      ? {
          subject: "SyncHUB alarmı: virüs tarayıcısı (ClamAV) yanıt vermiyor",
          text: `Virüs tarayıcısı ${ayrinti.son_yanit ?? "?"} zamanından beri yanıt vermiyor; bu sürede ek yüklemeleri reddedilir.${ayrinti.hata ? `\nHata: ${ayrinti.hata}` : ""}\nGünlüğe bakın ve yeniden başlatın: docker compose logs clamav; docker compose restart clamav\n\nAlarm zamanı: ${zaman}`,
        }
      : { subject: "SyncHUB alarmı kapandı: virüs tarayıcısı", text: `Virüs tarayıcısı yeniden yanıt veriyor; ek yüklemeleri taranıyor.\n\nZaman: ${zaman}` };
  }
  if (tur === "YEDEK") {
    return acildi
      ? {
          subject: "SyncHUB alarmı: günlük yedek alınamıyor",
          text: `Son başarılı yedek: ${ayrinti.son_basarili ?? "yok"}.${ayrinti.hata ? `\nSon denemenin hatası: ${ayrinti.hata}` : ""}\nYedek servisinin günlüğüne bakın: docker compose logs backup\n\nAlarm zamanı: ${zaman}`,
        }
      : { subject: "SyncHUB alarmı kapandı: günlük yedek", text: `Günlük yedek yeniden alındı.\n\nZaman: ${zaman}` };
  }
  return acildi
    ? {
        subject: "SyncHUB alarmı: ek deposu %80'i geçti",
        text: `Ek deposunun kullanımı ayrılan alanın %${Math.round(Number(ayrinti.oran ?? 0) * 100)}'ine ulaştı (${ayrinti.kullanilan_bayt} / ${ayrinti.kota_bayt} bayt).\nDepoya alan eklenmeli.\n\nAlarm zamanı: ${zaman}`,
      }
    : { subject: "SyncHUB alarmı kapandı: ek deposu", text: `Ek deposunun kullanımı %75'in altına indi.\n\nZaman: ${zaman}` };
}

/** İşi belirli aralıklarla çalıştırır; döndürülen fonksiyon zamanlayıcıyı durdurur. */
export function scheduleHealthChecks(db: Db, intervalMs: number, log: FastifyBaseLogger, opts: HealthOptions): () => Promise<void> {
  let running: Promise<unknown> | null = null;
  const tick = () => {
    if (running) return;
    running = runHealthChecks(db, opts, new Date(), log)
      .catch((err: unknown) => log.error({ err }, "sistem sağlığı işi başarısız"))
      .finally(() => {
        running = null;
      });
  };
  const timer = setInterval(tick, intervalMs);
  return async () => {
    clearInterval(timer);
    await running;
  };
}
