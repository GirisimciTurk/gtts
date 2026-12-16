/**
 * Talebin onaylayanı. Şartname v2 → Kim neyi görür, kural 7: "Onaylar çalışanın doğrudan
 * yöneticisine gider (düzeltme, izin, saha). Doğrudan yönetici izindeyse ve vekil atanmamışsa talep
 * bir üst kademeye geçer." ve kural 6 (vekalet).
 *
 * Doğrudan yönetici: çalışanın o tarihteki biriminin yöneticisi; çalışan o birimin yöneticisiyse (ya
 * da birimin yöneticisi yoksa) üst birimin yöneticisi. Yöneticinin şu an etkin bir vekaleti varsa talep
 * vekile gider; yönetici izinliyse ve vekili yoksa bir üst kademeye geçer.
 * Karar verebilenler: hesaplanan onaylayan ve çalışanın yönetici zincirindeki herkes (vekalet dahil);
 * kimse kendi talebine karar veremez.
 */
import { sql } from "drizzle-orm";
import { queryRows, type Db } from "../db/client.js";

const MAX_DEPTH = 20;

interface Unit {
  id: string;
  ust_birim_id: string | null;
  yonetici_id: string | null;
}

export async function resolveApprover(db: Db, employeeId: string, tarih: string, now = new Date()): Promise<string | null> {
  const [membership] = await queryRows<{ unit_id: string }>(
    db,
    sql`SELECT unit_id FROM unit_memberships
        WHERE employee_id = ${employeeId} AND baslangic <= ${tarih}::date AND (bitis IS NULL OR bitis > ${tarih}::date)`,
  );
  let unitId: string | null = membership?.unit_id ?? null;
  const n = now.toISOString();
  for (let depth = 0; unitId && depth < MAX_DEPTH; depth++) {
    const [unit] = await queryRows<Unit>(db, sql`SELECT id, ust_birim_id, yonetici_id FROM org_units WHERE id = ${unitId}`);
    if (!unit) return null;
    const manager = unit.yonetici_id;
    if (manager && manager !== employeeId) {
      const [state] = await queryRows<{ vekil: string | null; izinli: boolean }>(
        db,
        sql`SELECT
              (SELECT vekil_id FROM delegations
               WHERE veren_id = ${manager} AND baslangic <= ${n} AND bitis > ${n} AND iptal_zamani IS NULL
               ORDER BY baslangic DESC LIMIT 1) AS vekil,
              EXISTS (SELECT 1 FROM leave_requests r JOIN leave_types t ON t.id = r.leave_type_id
                      WHERE r.employee_id = ${manager} AND r.baslangic <= ${n} AND r.bitis > ${n}
                        AND (r.durum = 'ONAYLANDI' OR (r.durum = 'BEKLIYOR' AND t.ozel_nitelikli))) AS izinli`,
      );
      if (state?.vekil && state.vekil !== employeeId) return state.vekil;
      if (!state?.izinli) return manager;
    }
    unitId = unit.ust_birim_id;
  }
  return null;
}

/**
 * Talep bu kullanıcının onay kuyruğunda mı: hesaplanan onaylayan. Onaylayan yoksa (en üst kademedeki
 * kişi, örneğin genel müdür, ya da yöneticisi olmayan birim) talep İK'nın kuyruğuna düşer; aksi halde
 * kimsenin kuyruğunda görünmezdi. Şirketin yöneticileri (0064) sahibine ve İK'ya düşen talepleri birlikte görür.
 */
export async function ownsQueue(db: Db, userId: string, hr: boolean, employeeId: string, tarih: string, now = new Date()): Promise<boolean> {
  if (userId === employeeId) return false;
  const approver = await resolveApprover(db, employeeId, tarih, now);
  if (approver === userId || (approver === null && hr)) return true;
  const [r] = await queryRows<{ ok: boolean }>(db, sql`
    SELECT EXISTS (SELECT 1 FROM gtts_yonettigi_kok(${userId}::uuid) k JOIN org_units u ON u.id = k
                   WHERE ${approver}::uuid IS NULL OR u.yonetici_id = ${approver}::uuid) AS ok`);
  return r?.ok ?? false;
}

/**
 * Kullanıcı bu çalışanın talebine karar verebilir mi: hesaplanan onaylayan, yönetici zinciri ya da
 * (onaylayan yoksa) İK.
 */
export async function canDecide(db: Db, userId: string, employeeId: string, tarih: string, now = new Date(), hr = false): Promise<boolean> {
  if (userId === employeeId) return false;
  if (await ownsQueue(db, userId, hr, employeeId, tarih, now)) return true;
  const [r] = await queryRows<{ ok: boolean }>(db, sql`SELECT gtts_yonetir(${userId}::uuid, ${employeeId}::uuid, ${tarih}::date) AS ok`);
  return r?.ok ?? false;
}
