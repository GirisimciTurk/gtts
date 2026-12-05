import { sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { BOUNDARY_REACH_MS } from "./activity.js";

/** `db` ya da bir işlem (transaction): ikisinde de execute vardır. */
type Executor = Pick<Db, "execute">;

/**
 * Kuyruktaki günün yeniden yazılması (ON CONFLICT … DO UPDATE SET): yeni girdi geldi, gün hemen
 * hesaplanabilir; başarısız denemelerin sayacı sıfırlanır (bkz. jobs/daily-compute.ts).
 */
export const REQUEUE = sql`eklenme = clock_timestamp(), deneme = 0, son_hata = NULL, sonraki_deneme = clock_timestamp()`;

/**
 * Verilen anların düştüğü iş günlerini yeniden hesaplama kuyruğuna yazar (çalışanın saat
 * dilimiyle, 05:00 sınırına göre). Gün zaten kuyruktaysa `eklenme` güncellenir.
 *
 * `sinirPayi` (varsayılan): sınıra yakın (BOUNDARY_REACH_MS içinde) bir an komşu günü de yazar:
 * 05:00'i aşan çalışma kümesi önceki ya da sonraki güne yazılabilir (bkz. compute/activity.ts
 * dayBoundary), o andaki girdi (olay, saha, toplantı, sınıflandırma) komşu günü de değiştirir.
 * Günün kendisine bağlı girdiler (izin, vardiya, düzeltme, gün kapatma) için false ya da enqueueDates.
 */
export async function enqueueDays(db: Executor, employeeId: string, times: readonly Date[], sinirPayi = true): Promise<void> {
  if (times.length === 0) return;
  const pay = sinirPayi ? BOUNDARY_REACH_MS / 1000 : 0;
  await db.execute(sql`
    INSERT INTO recompute_queue (employee_id, is_gunu)
    SELECT DISTINCT e.id, (((t + make_interval(secs => k.fark)) AT TIME ZONE e.saat_dilimi) - interval '5 hours')::date
    FROM employees e, unnest(${sql.param(times.map((t) => t.toISOString()))}::timestamptz[]) AS t,
         (VALUES (0::float8), (${-pay}::float8), (${pay}::float8)) AS k (fark)
    WHERE e.id = ${employeeId}
    ON CONFLICT (employee_id, is_gunu) DO UPDATE SET ${REQUEUE}`);
}

/** Belirli iş günlerini kuyruğa yazar. */
export async function enqueueDates(db: Executor, employeeId: string, dates: readonly string[]): Promise<void> {
  if (dates.length === 0) return;
  await db.execute(sql`
    INSERT INTO recompute_queue (employee_id, is_gunu)
    SELECT DISTINCT ${employeeId}::uuid, d::date FROM unnest(${sql.param([...dates])}::text[]) AS d
    ON CONFLICT (employee_id, is_gunu) DO UPDATE SET ${REQUEUE}`);
}
