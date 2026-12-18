/**
 * Sends the queued task sync events (task_sync_outbox, filled by triggers in migrations/0065_gorev_esitleme.sql) to
 * EKYP: POST {EKYP_API_URL}/v1/hooks/synchub/gorev, signed like EKYP's hooks to SyncHUB (same shared secret):
 * `X-EKYP-Timestamp` and `X-EKYP-Signature: sha256=<hex HMAC-SHA256(secret, "<timestamp>.<body>")>`.
 *
 * - Events of one task go in order: an event waits while an earlier one of the same task is still pending.
 * - 2xx: sent. OLUSTUR stores the returned harici_id on the task. 400/422: rejected at once (EKYP will never accept it).
 *   Anything else (401, 503, 5xx, network): retried with exponential backoff, at most MAX_ATTEMPTS times.
 * - Runs every few seconds; with several server instances an advisory lock lets only one send.
 */
import { createHmac } from "node:crypto";
import { sql } from "drizzle-orm";
import type { FastifyBaseLogger } from "fastify";
import { queryRows, rowsOf, type Db } from "../db/client.js";
import { runInCompany } from "../db/company.js";

export const MAX_ATTEMPTS = 8;
/** First retry after this long, doubling each time (30 s … 64 min). */
const RETRY_BASE_MS = 30_000;
const BATCH = 50;
const TIMEOUT_MS = 15_000;
/** Distinct from the daily job and the health checks. */
const LOCK_KEY = 0x67_74_73_79; // "gtsy"

export interface TaskSyncTarget {
  /** EKYP API base, e.g. https://api.ekyp.tr */
  url: string;
  secret: string;
}

export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body: string; redirect: "manual"; signal: AbortSignal }) =>
  Promise<{ status: number; text(): Promise<string> }>;

export interface TaskSyncResult {
  calisti: boolean;
  gonderilen: number;
  reddedilen: number;
  ertelenen: number;
}

interface OutboxRow {
  id: string;
  olay_id: string;
  task_id: string;
  eylem: string;
  govde: Record<string, unknown>;
  deneme: number;
  harici_id: string | null;
}

export function taskSyncSignature(secret: string, timestamp: string, body: string): string {
  return "sha256=" + createHmac("sha256", secret).update(`${timestamp}.`).update(body).digest("hex");
}

export function retryDelayMs(deneme: number): number {
  return RETRY_BASE_MS * 2 ** Math.max(0, deneme - 1);
}

const endpoint = (base: string) => `${base.replace(/\/+$/, "")}/v1/hooks/synchub/gorev`;
const short = (s: string) => s.slice(0, 1000);

async function sendCompany(db: Db, target: TaskSyncTarget, fetchFn: FetchLike, now: Date, out: TaskSyncResult): Promise<void> {
  const due = await queryRows<OutboxRow>(db, sql`
    SELECT o.id, o.olay_id, o.task_id, o.eylem, o.govde, o.deneme, t.harici_id
    FROM task_sync_outbox o JOIN tasks t ON t.id = o.task_id
    WHERE o.durum = 'BEKLIYOR' AND o.sonraki_deneme <= ${now.toISOString()}::timestamptz
      AND NOT EXISTS (SELECT 1 FROM task_sync_outbox e WHERE e.task_id = o.task_id AND e.durum = 'BEKLIYOR' AND e.sira < o.sira)
    ORDER BY o.sira
    LIMIT ${BATCH}`);
  for (const row of due) {
    const reject = async (hata: string) => {
      await db.execute(sql`UPDATE task_sync_outbox SET durum = 'REDDEDILDI', son_hata = ${short(hata)}, deneme = deneme + 1 WHERE id = ${row.id}`);
      out.reddedilen++;
    };
    if (row.eylem !== "OLUSTUR" && !row.harici_id) {
      // Its OLUSTUR was rejected: the task is not in verimx7.
      await reject("Görev verimx7'de yok (oluşturulamadı)");
      continue;
    }
    const body = JSON.stringify({ olay_id: row.olay_id, ...row.govde, ...(row.eylem === "OLUSTUR" ? {} : { harici_id: row.harici_id }) });
    const ts = String(Math.floor(now.getTime() / 1000));
    let status = 0;
    let text = "";
    try {
      const res = await fetchFn(endpoint(target.url), {
        method: "POST",
        headers: { "content-type": "application/json", "x-ekyp-timestamp": ts, "x-ekyp-signature": taskSyncSignature(target.secret, ts, body) },
        body,
        redirect: "manual",
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      status = res.status;
      text = await res.text().catch(() => "");
    } catch (err) {
      text = (err as Error).message;
    }
    if (status >= 200 && status < 300) {
      if (row.eylem === "OLUSTUR") {
        let harici: unknown;
        try {
          harici = (JSON.parse(text) as { harici_id?: unknown }).harici_id;
        } catch {
          harici = undefined;
        }
        if (typeof harici !== "string" || !harici || harici.length > 200) {
          await retryOrReject(db, row, `EKYP yanıtında harici_id yok: ${text}`, now, out);
          continue;
        }
        // The task's own webhook may have arrived first and created a copy for the same person: then this task stays
        // unlinked rather than break the one-copy-per-person rule.
        await db.execute(sql`
          UPDATE tasks t SET harici_id = ${harici}
          WHERE t.id = ${row.task_id} AND t.harici_id IS NULL
            AND NOT EXISTS (SELECT 1 FROM tasks x WHERE x.harici_id = ${harici} AND x.atanan_id = t.atanan_id)`);
      }
      await db.execute(sql`
        UPDATE task_sync_outbox SET durum = 'GONDERILDI', gonderilme = ${now.toISOString()}::timestamptz, son_hata = NULL, deneme = deneme + 1
        WHERE id = ${row.id}`);
      out.gonderilen++;
    } else if (status === 400 || status === 422) {
      await reject(`${status}: ${text}`);
    } else {
      await retryOrReject(db, row, status ? `${status}: ${text}` : text || "bağlantı hatası", now, out);
    }
  }
}

async function retryOrReject(db: Db, row: OutboxRow, hata: string, now: Date, out: TaskSyncResult): Promise<void> {
  const deneme = row.deneme + 1;
  if (deneme >= MAX_ATTEMPTS) {
    await db.execute(sql`UPDATE task_sync_outbox SET durum = 'REDDEDILDI', deneme = ${deneme}, son_hata = ${short(hata)} WHERE id = ${row.id}`);
    out.reddedilen++;
    return;
  }
  await db.execute(sql`
    UPDATE task_sync_outbox SET deneme = ${deneme}, son_hata = ${short(hata)},
           sonraki_deneme = ${new Date(now.getTime() + retryDelayMs(deneme)).toISOString()}::timestamptz
    WHERE id = ${row.id}`);
  out.ertelenen++;
}

/** One round: every company with due events. */
export async function runTaskSync(db: Db, target: TaskSyncTarget, fetchFn: FetchLike = fetch, now = new Date(), log?: FastifyBaseLogger): Promise<TaskSyncResult> {
  const out: TaskSyncResult = { calisti: false, gonderilen: 0, reddedilen: 0, ertelenen: 0 };
  const lockClient = await db.$client.connect();
  try {
    const { rows } = await lockClient.query<{ ok: boolean }>("SELECT pg_try_advisory_lock($1) AS ok", [LOCK_KEY]);
    if (!rows[0]?.ok) return out;
    out.calisti = true;
    try {
      const companies = (await rowsOf<{ id: string }>(db, sql`SELECT gtts_esitleme_sirketleri(${now.toISOString()}::timestamptz) AS id`)).map((r) => r.id);
      for (const company of companies) {
        try {
          await runInCompany(company, () => sendCompany(db, target, fetchFn, now, out));
        } catch (err) {
          if (!log) throw err;
          log.error({ err, sirket: company }, "task sync send failed");
        }
      }
    } finally {
      await lockClient.query("SELECT pg_advisory_unlock($1)", [LOCK_KEY]);
    }
  } finally {
    lockClient.release();
  }
  return out;
}

/** Runs the sender every `intervalMs`; the returned function stops it. */
export function scheduleTaskSync(db: Db, target: TaskSyncTarget, intervalMs: number, log: FastifyBaseLogger, fetchFn: FetchLike = fetch): () => Promise<void> {
  let running: Promise<unknown> | null = null;
  const tick = () => {
    if (running) return;
    running = runTaskSync(db, target, fetchFn, new Date(), log)
      .then((r) => {
        if (r.gonderilen || r.reddedilen || r.ertelenen) log.info(r, "verimx7 task sync");
      })
      .catch((err: unknown) => log.error({ err }, "verimx7 task sync failed"))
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
