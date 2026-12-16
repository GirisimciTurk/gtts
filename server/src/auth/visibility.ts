/**
 * Bir kullanıcının canlı durumunu görebildiği çalışanlar. Şartname v2 → Organizasyon hiyerarşisi
 * ve görünürlük → "Kim neyi görür" tablosunun "Geliş/çıkış, canlı durum" satırı:
 * kendisi, aynı ekip, yönetici zinciri (yöneticisi olduğu birim ve tüm alt birimleri; vekalet
 * süresince vekâlet verenin birimleri), ofis müdürü (kendi ofisi) ve İK (herkes).
 *
 * Görünürlük hiyerarşiden hesaplanır; kimseye tek tek yetki verilmez. Bu kontrolün veritabanında
 * RLS ile de uygulanması ayrı bir iştir (README → Sıradaki).
 */
import { sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import type { AuthUser } from "./user-token.js";

export async function presenceVisibleEmployees(db: Db, user: AuthUser, tarih: string): Promise<string[]> {
  const me = user.employeeId;
  const ik = user.roller.has("IK");
  const res = await db.execute(sql`
    WITH RECURSIVE
    yetki AS (
      SELECT ${me}::uuid AS id
      UNION
      SELECT veren_id FROM delegations
      WHERE vekil_id = ${me} AND baslangic <= now() AND bitis > now() AND iptal_zamani IS NULL
    ),
    yonetilen AS (
      SELECT id FROM (
        SELECT u.id FROM org_units u WHERE u.yonetici_id IN (SELECT id FROM yetki)
        UNION ALL SELECT k FROM gtts_yonettigi_kok(${me}::uuid) k
      ) tepe
      UNION
      SELECT c.id FROM org_units c JOIN yonetilen y ON c.ust_birim_id = y.id
    ),
    uyelik AS (
      SELECT employee_id, unit_id FROM unit_memberships
      WHERE baslangic <= ${tarih}::date AND (bitis IS NULL OR bitis > ${tarih}::date)
    )
    SELECT e.id FROM employees e
    WHERE e.aktif AND (
      e.id = ${me}
      OR ${ik}::boolean
      OR e.id IN (SELECT employee_id FROM uyelik WHERE unit_id IN (SELECT id FROM yonetilen))
      OR e.id IN (SELECT a.employee_id FROM uyelik a JOIN uyelik b ON a.unit_id = b.unit_id WHERE b.employee_id = ${me})
      OR e.office_id IN (SELECT id FROM offices WHERE mudur_id = ${me})
    )
    ORDER BY e.id`);
  return (res.rows as { id: string }[]).map((r) => r.id);
}
