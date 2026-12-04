import { sql } from "drizzle-orm";
import { queryRows, type Db } from "../db/client.js";

/**
 * Günlük mola hakkı (dk): kişide tanımlıysa o, yoksa o günkü ekibinden yukarı doğru ilk tanımlı birim;
 * hiçbiri yoksa null (kural uygulanmaz).
 */
export async function breakAllowance(db: Db, employeeId: string, tarih: string): Promise<number | null> {
  const [r] = await queryRows<{ dk: number | null }>(
    db,
    sql`WITH RECURSIVE zincir AS (
          SELECT u.id, u.ust_birim_id, u.gunluk_mola_dk, 0 AS derinlik
          FROM unit_memberships m JOIN org_units u ON u.id = m.unit_id
          WHERE m.employee_id = ${employeeId} AND m.baslangic <= ${tarih}::date AND (m.bitis IS NULL OR m.bitis > ${tarih}::date)
          UNION ALL
          SELECT p.id, p.ust_birim_id, p.gunluk_mola_dk, z.derinlik + 1 FROM org_units p JOIN zincir z ON p.id = z.ust_birim_id
          WHERE z.derinlik < 20
        )
        SELECT coalesce(
          (SELECT gunluk_mola_dk FROM employees WHERE id = ${employeeId}),
          (SELECT gunluk_mola_dk FROM zincir WHERE gunluk_mola_dk IS NOT NULL ORDER BY derinlik LIMIT 1)
        )::int AS dk`,
  );
  return r?.dk ?? null;
}
