/**
 * Hata kaydı (Sistem → Hatalar): masaüstü uygulamasının, panelin ve sunucunun kendi hataları kendiliğinden
 * toplanır (migrations/0042_hata_kaydi.sql). Aynı hata aynı kaynaktan aynı gün tek satırda sayılır; grup
 * anahtarı parmak izidir: kaynak, düzey, bileşen ve sayılardan arındırılmış ileti.
 *
 * Sunucunun hataları iki yoldan gelir: beklenmeyen 5xx yanıtlar hata işleyicisinden (istek bağlamıyla) ve
 * günlükçüye error/fatal düzeyinde yazılan her şey (arka plan işleri, yakalanmamış istisnalar) pino
 * kancasından. Kayıt yanıtı ya da işi bekletmez: kuyruğa alınır, birkaç saniyede bir yazılır.
 */
import { createHash } from "node:crypto";
import { sql } from "drizzle-orm";
import type { ERROR_LEVELS, ERROR_SOURCES } from "@gtts/api";
import { queryRows, type Db } from "./db/client.js";
import { currentCompany, HOME_COMPANY, runInCompany } from "./db/company.js";

export type ErrorSource = (typeof ERROR_SOURCES)[number];
export type ErrorLevel = (typeof ERROR_LEVELS)[number];

export interface ErrorRecord {
  kaynak: ErrorSource;
  duzey: ErrorLevel;
  bilesen: string;
  mesaj: string;
  ayrinti?: Record<string, unknown>;
  zaman?: Date;
  adet?: number;
}

export interface ErrorOrigin {
  /** device:<id>, kisi:<id> ya da sunucu. */
  anahtar: string;
  deviceId?: string | null;
  employeeId?: string | null;
  surum?: string | null;
  platform?: string | null;
}

/** Kaynak başına günde en fazla bu kadar ayrı hata (tekrarlar sayılır, sınırı doldurmaz). */
export const DAILY_DISTINCT_LIMIT = 300;
export const RETENTION_DAYS = 90;
const DETAIL_MAX = 16_000;
const MAX_PAST_MS = 7 * 86_400_000;

/** Sayıları, kimlikleri ve onaltılı dizileri tek işarete indirir: aynı hatanın farklı değerli iletileri bir grupta. */
export function normalizeMessage(mesaj: string): string {
  return mesaj
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "<kimlik>")
    .replace(/\b0x[0-9a-f]+\b/gi, "<sayı>")
    .replace(/\b[0-9a-f]{12,}\b/gi, "<özet>")
    .replace(/\d+([.,:]\d+)*/g, "<sayı>")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 500);
}

export function fingerprint(kaynak: ErrorSource, duzey: ErrorLevel, bilesen: string, mesaj: string): string {
  return createHash("sha256").update(`${kaynak}\n${duzey}\n${bilesen}\n${normalizeMessage(mesaj)}`).digest("hex").slice(0, 16);
}

/** Büyük ayrıntı kısaltılır (pg sınırı 32 KB). */
function boundedDetail(ayrinti: Record<string, unknown> | undefined): string {
  const json = JSON.stringify(ayrinti ?? {});
  if (json.length <= DETAIL_MAX) return json;
  return JSON.stringify({ kisaltildi: true, ozet: json.slice(0, DETAIL_MAX - 100) });
}

/** İstemci saati: gelecekteyse ya da 7 günden eskiyse sunucu saati. */
function clampTime(zaman: Date | undefined, now: Date): Date {
  if (!zaman || Number.isNaN(zaman.getTime())) return now;
  const t = zaman.getTime();
  return t > now.getTime() + 5 * 60_000 || t < now.getTime() - MAX_PAST_MS ? now : zaman;
}

/**
 * Hataları yazar: aynı (parmak izi, kaynak, gün) satırı varsa adet artar ve son ileti ile ayrıntı güncellenir;
 * yoksa kaynağın günlük sınırı dolmadıysa yeni satır açılır.
 */
export async function recordErrors(db: Db, origin: ErrorOrigin, records: ErrorRecord[], now = new Date()): Promise<{ kabul: number; atlanan: number }> {
  let kabul = 0;
  let atlanan = 0;
  for (const r of records) {
    const zaman = clampTime(r.zaman, now);
    const gun = zaman.toISOString().slice(0, 10);
    const bilesen = r.bilesen.slice(0, 200) || "?";
    const mesaj = r.mesaj.slice(0, 2000) || "?";
    const iz = fingerprint(r.kaynak, r.duzey, bilesen, mesaj);
    const adet = Math.max(1, Math.min(r.adet ?? 1, 1_000_000));
    const ayrinti = boundedDetail(r.ayrinti);
    const guncellendi = await db.execute(sql`
      UPDATE error_reports SET adet = adet + ${adet}, mesaj = ${mesaj}, ayrinti = ${ayrinti}::jsonb,
             son_zaman = greatest(son_zaman, ${zaman.toISOString()}::timestamptz),
             ilk_zaman = least(ilk_zaman, ${zaman.toISOString()}::timestamptz),
             surum = coalesce(${origin.surum ?? null}, surum), platform = coalesce(${origin.platform ?? null}, platform)
      WHERE parmak_izi = ${iz} AND kaynak_anahtari = ${origin.anahtar} AND gun = ${gun}::date`);
    if (guncellendi.rowCount) {
      kabul++;
      continue;
    }
    const [sayi] = await queryRows<{ n: number }>(
      db,
      sql`SELECT count(*)::int AS n FROM error_reports WHERE kaynak_anahtari = ${origin.anahtar} AND gun = ${gun}::date`,
    );
    if ((sayi?.n ?? 0) >= DAILY_DISTINCT_LIMIT) {
      atlanan++;
      continue;
    }
    await db.execute(sql`
      INSERT INTO error_reports (parmak_izi, kaynak, duzey, bilesen, mesaj, ayrinti, kaynak_anahtari, device_id, employee_id,
                                 surum, platform, gun, ilk_zaman, son_zaman, adet)
      VALUES (${iz}, ${r.kaynak}, ${r.duzey}, ${bilesen}, ${mesaj}, ${ayrinti}::jsonb, ${origin.anahtar}, ${origin.deviceId ?? null},
              ${origin.employeeId ?? null}, ${origin.surum ?? null}, ${origin.platform ?? null}, ${gun}::date,
              ${zaman.toISOString()}::timestamptz, ${zaman.toISOString()}::timestamptz, ${adet})
      ON CONFLICT (sirket_id, parmak_izi, kaynak_anahtari, gun) DO UPDATE SET adet = error_reports.adet + EXCLUDED.adet,
        mesaj = EXCLUDED.mesaj, ayrinti = EXCLUDED.ayrinti, son_zaman = greatest(error_reports.son_zaman, EXCLUDED.son_zaman)`);
    kabul++;
  }
  return { kabul, atlanan };
}

/** 90 günden eski kayıtları siler (sistem sağlığı işi saatte bir çağırır). */
export async function purgeOldErrors(db: Db, now = new Date()): Promise<number> {
  const res = await db.execute(sql`DELETE FROM error_reports WHERE gun < (${now.toISOString()}::timestamptz - make_interval(days => ${RETENTION_DAYS}))::date`);
  return res.rowCount ?? 0;
}

interface QueuedError extends ErrorRecord {
  origin: ErrorOrigin;
  /** Company the error happened in; errors outside any company go to the first one, which runs the server. */
  sirket: string;
}

/**
 * Sunucunun kendi hataları: kuyruğa alınır, 2 sn içinde topluca yazılır. Yazma başarısız olursa günlükçüye
 * değil standart hataya yazılır (günlükçü kancası yeniden buraya gelir, döngü olmasın).
 */
export class ServerErrorSink {
  private queue: QueuedError[] = [];
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<void> | null = null;

  constructor(private readonly db: Db, private readonly maxQueue = 200) {}

  record(r: ErrorRecord, origin: Partial<ErrorOrigin> = {}): void {
    if (this.queue.length >= this.maxQueue) return;
    this.queue.push({ ...r, zaman: r.zaman ?? new Date(), origin: { anahtar: "sunucu", ...origin }, sirket: currentCompany() ?? HOME_COMPANY });
    if (!this.timer) {
      this.timer = setTimeout(() => {
        this.timer = null;
        void this.flush();
      }, 2000);
      this.timer.unref();
    }
  }

  async flush(): Promise<void> {
    if (this.running) await this.running;
    const batch = this.queue.splice(0);
    if (!batch.length) return;
    this.running = (async () => {
      for (const { origin, sirket, ...r } of batch) {
        try {
          await runInCompany(sirket, () => recordErrors(this.db, origin, [r]));
        } catch (e) {
          process.stderr.write(`hata kaydı yazılamadı: ${e instanceof Error ? e.message : String(e)}\n`);
        }
      }
    })();
    await this.running;
    this.running = null;
  }

  async close(): Promise<void> {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    await this.flush();
  }
}

/** Günlük nesnesindeki değerlerden ayrıntı: hata nesnesi (ileti, yığın) ve basit alanlar. */
export function logDetail(obj: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (k === "hata_kaydedildi" || k === "req" || k === "res") continue;
    if (v instanceof Error) {
      out[k] = { ileti: v.message, tur: v.name, yigin: v.stack?.split("\n").slice(0, 25).join("\n") };
    } else if (v === null || ["string", "number", "boolean"].includes(typeof v)) {
      out[k] = typeof v === "string" ? v.slice(0, 2000) : v;
    }
  }
  return out;
}

/**
 * pino `hooks.logMethod`: error (50) ve fatal (60) düzeyindeki her günlük satırı hata kaydına da gider.
 * Hata işleyicisi isteği kendisi kaydettiği için `hata_kaydedildi` taşıyan satırlar atlanır.
 */
export function logCaptureHook(sink: ServerErrorSink) {
  return function logMethod(this: { bindings?: () => Record<string, unknown> }, args: unknown[], method: (...a: unknown[]) => void, level: number) {
    if (level >= 50) {
      try {
        const [first, second] = args;
        const obj = first && typeof first === "object" && !(first instanceof Error) ? (first as Record<string, unknown>) : {};
        if (!obj.hata_kaydedildi) {
          const err = first instanceof Error ? first : obj.err instanceof Error ? obj.err : null;
          const mesaj = typeof first === "string" ? first : typeof second === "string" ? second : (err?.message ?? "günlük hatası");
          const ayrinti = { ...logDetail(obj), ...(err && !obj.err ? logDetail({ err }) : {}) };
          const reqId = this.bindings?.().reqId;
          sink.record({
            kaynak: "SUNUCU",
            duzey: level >= 60 ? "COKME" : "HATA",
            bilesen: reqId ? "istek" : "arka plan",
            mesaj,
            ayrinti: reqId ? { ...ayrinti, istek: reqId } : ayrinti,
          });
        }
      } catch {
        // Kayıt günlüğü engellemez.
      }
    }
    method.apply(this, args);
  };
}
