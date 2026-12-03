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
 *
 * Alarm açılınca ve kapanınca, SMTP ve ALARM_EMAIL tanımlıysa e-posta gider. Alarmlar kişi verisi
 * taşımaz: ofis kodu ve sayılar.
 */
import { sql } from "drizzle-orm";
import type { FastifyBaseLogger } from "fastify";
import { queryRows, type Db } from "../db/client.js";
import { loadDayCalendar, loadEmployee } from "../compute/recompute.js";
import { subtract } from "../compute/intervals.js";
import { businessDayOf, businessDayWindow, localRange, type Interval } from "../compute/tz.js";
import type { Mailer } from "./email-digest.js";

/** Advisory lock anahtarı ("GTTS" + iş no). */
const LOCK_KEY = 0x47545453_02;
export const OFFICE_SILENCE_MS = 15 * 60 * 1000;
export const STORAGE_ALARM_RATIO = 0.8;
export const STORAGE_CLEAR_RATIO = 0.75;
const CLOSED_RETENTION_DAYS = 365;

export type AlarmType = "OFIS_SESSIZ" | "DEPO_DOLULUK";
type Detail = Record<string, string | number | null>;

export interface HealthOptions {
  /** Ek deposuna ayrılan alan (bayt). */
  quotaBytes: number;
  mailer?: Mailer | null;
  /** Alarm e-postalarının alıcıları (sistem yöneticisi). */
  recipients?: readonly string[];
}

export interface HealthRunResult {
  calisti: boolean;
  acilan: { tur: AlarmType; hedef: string }[];
  kapanan: { tur: AlarmType; hedef: string }[];
}

/** Ofisin şu an sessiz olup olmadığı: beklenen çalışan sayısı ve son 15 dakikadaki olay sayısı. */
export async function officeSilence(db: Db, now: Date): Promise<Map<string, Detail>> {
  const people = await queryRows<{ id: string; kod: string }>(
    db,
    sql`SELECT e.id, o.kod FROM employees e JOIN offices o ON o.id = e.office_id
        WHERE o.tur = 'OFIS' AND o.kod IS NOT NULL AND e.aktif
          AND (e.ayrilis IS NULL OR e.ayrilis >= (${now.toISOString()}::timestamptz AT TIME ZONE e.saat_dilimi)::date)
          AND (e.ise_giris IS NULL OR e.ise_giris <= (${now.toISOString()}::timestamptz AT TIME ZONE e.saat_dilimi)::date)`,
  );
  const from = new Date(now.getTime() - OFFICE_SILENCE_MS);
  const expected = new Map<string, number>();
  const members = new Map<string, string[]>();
  for (const p of people) {
    members.set(p.kod, [...(members.get(p.kod) ?? []), p.id]);
    if (await expectedAt(db, p.id, from, now)) expected.set(p.kod, (expected.get(p.kod) ?? 0) + 1);
  }
  const silent = new Map<string, Detail>();
  for (const [kod, beklenen] of expected) {
    const ids = members.get(kod)!;
    const [r] = await queryRows<{ son: number; son_olay: string | null }>(
      db,
      sql`SELECT count(*) FILTER (WHERE sunucu_zamani >= ${from.toISOString()}::timestamptz)::int AS son,
                 max(sunucu_zamani)::text AS son_olay
          FROM agent_events
          WHERE employee_id = ANY(${`{${ids.join(",")}}`}::uuid[])
            AND sunucu_zamani >= ${now.toISOString()}::timestamptz - interval '24 hours'
            AND sunucu_zamani <= ${now.toISOString()}::timestamptz`,
    );
    if (!r || r.son === 0) {
      silent.set(kod, { beklenen_calisan: beklenen, son_olay: r?.son_olay ? new Date(r.son_olay).toISOString() : null });
    }
  }
  return silent;
}

/** Çalışan [from, now] aralığının tamamında ofiste çalışıyor olmalı mıydı. */
async function expectedAt(db: Db, employeeId: string, from: Date, now: Date): Promise<boolean> {
  const emp = await loadEmployee(db, employeeId);
  if (!emp) return false;
  const tarih = businessDayOf(now, emp.saatDilimi);
  const { calendar, fieldIntervals } = await loadDayCalendar(db, emp, tarih, businessDayWindow(tarih, emp.saatDilimi));
  if (!calendar.mesai) return false;
  const minus: Interval[] = [...calendar.calisilmayan, ...fieldIntervals];
  if (emp.ogleBaslangic && emp.ogleBitis) {
    minus.push(localRange(tarih, emp.ogleBaslangic, emp.ogleBitis, emp.ofisSaatDilimi ?? emp.saatDilimi));
  }
  return subtract(calendar.mesai, minus).some((i) => i.baslangic <= from && i.bitis >= now);
}

/** Ek deposunda kullanılan alan: imha edilmemiş eklerin boyutu. */
export async function storageUsage(db: Db): Promise<number> {
  const [r] = await queryRows<{ bayt: string }>(
    db,
    sql`SELECT coalesce(sum(boyut_bayt), 0)::text AS bayt FROM attachments WHERE durum <> 'IMHA'`,
  );
  return Number(r?.bayt ?? 0);
}

export async function runHealthChecks(db: Db, opts: HealthOptions, now = new Date(), log?: FastifyBaseLogger): Promise<HealthRunResult> {
  const pool = db.$client;
  const lockClient = await pool.connect();
  try {
    const { rows } = await lockClient.query<{ ok: boolean }>("SELECT pg_try_advisory_lock($1) AS ok", [LOCK_KEY]);
    if (!rows[0]?.ok) return { calisti: false, acilan: [], kapanan: [] };
    try {
      return await runLocked(db, opts, now, log);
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

async function runLocked(db: Db, opts: HealthOptions, now: Date, log: FastifyBaseLogger | undefined): Promise<HealthRunResult> {
  const open = await queryRows<OpenAlarm>(db, sql`SELECT id::text, tur, hedef FROM system_alarms WHERE bitis IS NULL`);
  const isOpen = (tur: AlarmType, hedef: string) => open.some((a) => a.tur === tur && a.hedef === hedef);

  const desired = new Map<string, { tur: AlarmType; hedef: string; ayrinti: Detail }>();
  for (const [kod, ayrinti] of await officeSilence(db, now)) {
    desired.set(`OFIS_SESSIZ|${kod}`, { tur: "OFIS_SESSIZ", hedef: kod, ayrinti });
  }
  const used = await storageUsage(db);
  const oran = opts.quotaBytes > 0 ? used / opts.quotaBytes : 0;
  const esik = isOpen("DEPO_DOLULUK", "ekler") ? STORAGE_CLEAR_RATIO : STORAGE_ALARM_RATIO;
  if (oran >= esik) {
    desired.set("DEPO_DOLULUK|ekler", {
      tur: "DEPO_DOLULUK",
      hedef: "ekler",
      ayrinti: { kullanilan_bayt: used, kota_bayt: opts.quotaBytes, oran: Math.round(oran * 1000) / 1000 },
    });
  }

  const result: HealthRunResult = { calisti: true, acilan: [], kapanan: [] };
  for (const a of desired.values()) {
    if (isOpen(a.tur, a.hedef)) continue;
    const inserted = await queryRows<{ id: string }>(
      db,
      sql`INSERT INTO system_alarms (tur, hedef, baslangic, ayrinti)
          VALUES (${a.tur}, ${a.hedef}, ${now.toISOString()}::timestamptz, ${JSON.stringify(a.ayrinti)}::jsonb)
          ON CONFLICT (tur, hedef) WHERE bitis IS NULL DO NOTHING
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
          subject: `GTTS alarmı: ${hedef} ofisinden 15 dakikadır olay gelmiyor`,
          text: `${hedef} ofisinde mesai içinde ${ayrinti.beklenen_calisan ?? "?"} çalışan bekleniyor, ancak 15 dakikadır hiçbir ajandan olay gelmedi.\nSon olay: ${ayrinti.son_olay ?? "son 24 saatte yok"}\nOfisin ağ bağlantısını ve Zaman Servisine erişimi kontrol edin.\n\nAlarm zamanı: ${zaman}`,
        }
      : { subject: `GTTS alarmı kapandı: ${hedef} ofisi`, text: `${hedef} ofisi için açılan sessizlik alarmı kapandı.\n\nZaman: ${zaman}` };
  }
  return acildi
    ? {
        subject: "GTTS alarmı: ek deposu %80'i geçti",
        text: `Ek deposunun kullanımı ayrılan alanın %${Math.round(Number(ayrinti.oran ?? 0) * 100)}'ine ulaştı (${ayrinti.kullanilan_bayt} / ${ayrinti.kota_bayt} bayt).\nDepoya alan eklenmeli.\n\nAlarm zamanı: ${zaman}`,
      }
    : { subject: "GTTS alarmı kapandı: ek deposu", text: `Ek deposunun kullanımı %75'in altına indi.\n\nZaman: ${zaman}` };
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
