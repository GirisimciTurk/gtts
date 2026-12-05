import { sql } from "drizzle-orm";
import { queryRows, type Db } from "../db/client.js";

/**
 * Günlük mola hakkı (dk): kişide tanımlıysa o, yoksa o günkü ekibinden yukarı doğru ilk tanımlı birim;
 * hiçbiri yoksa null (kural uygulanmaz).
 */
export async function breakAllowance(db: Db, employeeId: string, tarih: string): Promise<number | null> {
  return (await breakAllowances(db, [employeeId], tarih)).get(employeeId) ?? null;
}

/** Birden çok kişinin o günkü mola hakkı (dk), tek sorguyla; kural breakAllowance ile aynı. */
export async function breakAllowances(db: Db, employeeIds: readonly string[], tarih: string): Promise<Map<string, number | null>> {
  if (employeeIds.length === 0) return new Map();
  const ids = sql.param(employeeIds);
  const rows = await queryRows<{ employee_id: string; dk: number | null }>(
    db,
    sql`WITH RECURSIVE zincir AS (
          SELECT m.employee_id, u.id, u.ust_birim_id, u.gunluk_mola_dk, 0 AS derinlik
          FROM unit_memberships m JOIN org_units u ON u.id = m.unit_id
          WHERE m.employee_id = ANY(${ids}::uuid[]) AND m.baslangic <= ${tarih}::date AND (m.bitis IS NULL OR m.bitis > ${tarih}::date)
          UNION ALL
          SELECT z.employee_id, p.id, p.ust_birim_id, p.gunluk_mola_dk, z.derinlik + 1 FROM org_units p JOIN zincir z ON p.id = z.ust_birim_id
          WHERE z.derinlik < 20
        )
        SELECT e.id AS employee_id, coalesce(
          e.gunluk_mola_dk,
          (SELECT z.gunluk_mola_dk FROM zincir z WHERE z.employee_id = e.id AND z.gunluk_mola_dk IS NOT NULL ORDER BY z.derinlik LIMIT 1)
        )::int AS dk
        FROM employees e WHERE e.id = ANY(${ids}::uuid[])`,
  );
  return new Map(rows.map((r) => [r.employee_id, r.dk]));
}
