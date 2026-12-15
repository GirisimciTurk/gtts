import { sql } from "drizzle-orm";
import type { Db } from "./db/client.js";

type Executor = Pick<Db, "execute">;

/**
 * Next personnel (P-0001…) or unit (B-0001…) number of this company. The lock is per company and held until the
 * transaction ends; numbers of people whose data was destroyed are not given again.
 */
export async function nextNumber(tx: Executor, tur: "P" | "B"): Promise<string> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`numara:${tur}:`} || gtts_varsayilan_sirket()::text))`);
  const kaynak = tur === "P"
    ? sql`SELECT crm_personel_id AS no FROM employees UNION ALL SELECT crm_personel_id FROM person_destructions`
    : sql`SELECT crm_birim_id AS no FROM org_units`;
  const { rows } = await tx.execute<{ n: number }>(sql`
    SELECT coalesce(max(substr(no, 3)::int), 0) + 1 AS n FROM (${kaynak}) x WHERE no ~ ${`^${tur}-[0-9]{1,8}$`}`);
  return `${tur}-${String(rows[0]!.n).padStart(4, "0")}`;
}
