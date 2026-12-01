import { sql } from "drizzle-orm";
import type { Db } from "../db/client.js";

/** `db` ya da bir işlem (transaction): ikisinde de execute vardır. */
type Executor = Pick<Db, "execute">;

/**
 * Verilen anların düştüğü iş günlerini yeniden hesaplama kuyruğuna yazar (çalışanın saat
 * dilimiyle, 05:00 sınırına göre). Gün zaten kuyruktaysa `eklenme` güncellenir.
 */
export async function enqueueDays(db: Executor, employeeId: string, times: readonly Date[]): Promise<void> {
  if (times.length === 0) return;
  await db.execute(sql`
    INSERT INTO recompute_queue (employee_id, is_gunu)
    SELECT DISTINCT e.id, ((t AT TIME ZONE e.saat_dilimi) - interval '5 hours')::date
    FROM employees e, unnest(${sql.param(times.map((t) => t.toISOString()))}::timestamptz[]) AS t
    WHERE e.id = ${employeeId}
    ON CONFLICT (employee_id, is_gunu) DO UPDATE SET eklenme = clock_timestamp()`);
}
