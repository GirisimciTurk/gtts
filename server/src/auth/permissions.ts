/**
 * Yetkiler · 2026-12-04 kararı (bkz. packages/api/src/manage.ts ve migrations/0033_yonetim.sql).
 *
 * Etkin yetki kaynakları:
 * - GENEL_MUDUR: şirket biriminin (ust_birim_id NULL, tur SIRKET) yöneticisi, vekili ya da şirket yöneticisi
 *   (employees.sirket_yoneticisi, 0064); her yetki, şirket geneli.
 * - YONETICI: birim yöneticisi (vekalet dahil); yönettiği birimlerde PERSONEL_GORUNTULE ve GOREV_ATA.
 * - ROL: CRM token'ındaki roller (IK, MUHASEBE, SISTEM_YONETICISI → SISTEM_YONETIMI), şirket geneli.
 * - SABLON ve KISI: permission_assignments; kapsam birim (alt birimler dahil) ya da şirket.
 * permission_revokes SABLON, KISI ve ROL kaynaklı yetkiyi kaldırır; GENEL_MUDUR ve YONETICI kaldırılamaz.
 */
import { sql } from "drizzle-orm";
import { PERMISSIONS, type Permission, type PermissionScope } from "@gtts/api";
import { queryRows, type Db } from "../db/client.js";
import { HttpError } from "../http-error.js";
import type { UserRole } from "./user-token.js";

type Source = PermissionScope["kaynaklar"][number];

export interface Scope {
  sirket: boolean;
  birimler: Set<string>;
  kaynaklar: Set<Source>;
}

export interface Permissions {
  genelMudur: boolean;
  yetkiler: Map<Permission, Scope>;
}

export const ROLE_PERMISSION: Record<UserRole, Permission> = { IK: "IK", MUHASEBE: "MUHASEBE", SISTEM_YONETICISI: "SISTEM_YONETIMI" };

interface Executor {
  execute: Db["execute"];
}

export async function loadPermissions(db: Executor, employeeId: string, tokenRoles: Iterable<UserRole> = []): Promise<Permissions> {
  const rows = await queryRows<{ yetki: Permission | null; birim: string | null; kaynak: Source | null; gm: boolean }>(
    db as Db,
    sql`WITH RECURSIVE
        kisi AS (
          SELECT ${employeeId}::uuid AS id
          UNION
          SELECT veren_id FROM delegations
          WHERE vekil_id = ${employeeId}::uuid AND baslangic <= now() AND bitis > now() AND iptal_zamani IS NULL
        ),
        gm AS (
          SELECT EXISTS (SELECT 1 FROM org_units WHERE ust_birim_id IS NULL AND tur = 'SIRKET'
                         AND yonetici_id IN (SELECT id FROM kisi))
                 OR EXISTS (SELECT 1 FROM gtts_yonettigi_kok(${employeeId}::uuid)) AS var
        ),
        kaldirilan AS (SELECT yetki FROM permission_revokes WHERE employee_id = ${employeeId}::uuid),
        atama AS (
          SELECT y AS yetki, a.birim_id, 'SABLON' AS kaynak
          FROM permission_assignments a JOIN permission_templates t ON t.id = a.template_id, unnest(t.yetkiler) y
          WHERE a.employee_id = ${employeeId}::uuid AND y NOT IN (SELECT yetki FROM kaldirilan)
          UNION ALL
          SELECT a.yetki, a.birim_id, 'KISI' FROM permission_assignments a
          WHERE a.employee_id = ${employeeId}::uuid AND a.yetki IS NOT NULL AND a.yetki NOT IN (SELECT yetki FROM kaldirilan)
          UNION ALL
          SELECT y, u.id, 'YONETICI' FROM org_units u, unnest(ARRAY['PERSONEL_GORUNTULE', 'GOREV_ATA']) y
          WHERE u.yonetici_id IN (SELECT id FROM kisi)
        ),
        kapsam AS (
          SELECT yetki, kaynak, birim_id AS id FROM atama WHERE birim_id IS NOT NULL
          UNION
          SELECT k.yetki, k.kaynak, c.id FROM org_units c JOIN kapsam k ON c.ust_birim_id = k.id
        )
        SELECT yetki, NULL::uuid AS birim, kaynak, (SELECT var FROM gm) AS gm FROM atama WHERE birim_id IS NULL
        UNION ALL
        SELECT yetki, id, kaynak, (SELECT var FROM gm) FROM kapsam
        UNION ALL
        SELECT NULL, NULL, NULL, (SELECT var FROM gm)`,
  );
  const revoked = new Set(
    (await queryRows<{ yetki: string }>(db as Db, sql`SELECT yetki FROM permission_revokes WHERE employee_id = ${employeeId}::uuid`)).map((r) => r.yetki),
  );
  const genelMudur = rows[0]?.gm ?? false;
  const yetkiler = new Map<Permission, Scope>();
  const add = (yetki: Permission, birim: string | null, kaynak: Source) => {
    if (!(PERMISSIONS as readonly string[]).includes(yetki)) return;
    let s = yetkiler.get(yetki);
    if (!s) yetkiler.set(yetki, (s = { sirket: false, birimler: new Set(), kaynaklar: new Set() }));
    if (birim === null) s.sirket = true;
    else s.birimler.add(birim);
    s.kaynaklar.add(kaynak);
  };
  if (genelMudur) for (const p of PERMISSIONS) add(p, null, "GENEL_MUDUR");
  for (const r of new Set(tokenRoles)) {
    const p = ROLE_PERMISSION[r];
    if (p && !revoked.has(p)) add(p, null, "ROL");
  }
  for (const r of rows) if (r.yetki && r.kaynak) add(r.yetki, r.birim, r.kaynak);
  return { genelMudur, yetkiler };
}

/** Yetki, verilen birimi (null: şirket genelini) kapsıyor mu. */
export function covers(p: Permissions, yetki: Permission, unitId: string | null): boolean {
  const s = p.yetkiler.get(yetki);
  if (!s) return false;
  return s.sirket || (unitId !== null && s.birimler.has(unitId));
}

export function hasAny(p: Permissions, yetki: Permission): boolean {
  const s = p.yetkiler.get(yetki);
  return Boolean(s && (s.sirket || s.birimler.size > 0));
}

export function requireCovers(p: Permissions, yetki: Permission, unitId: string | null, mesaj: string): void {
  if (!covers(p, yetki, unitId)) throw new HttpError(403, mesaj);
}

export function toScopes(p: Permissions): PermissionScope[] {
  return PERMISSIONS.filter((y) => p.yetkiler.has(y)).map((y) => {
    const s = p.yetkiler.get(y)!;
    return { yetki: y, sirket: s.sirket, birimler: s.sirket ? [] : [...s.birimler].sort(), kaynaklar: [...s.kaynaklar].sort() };
  });
}

/** Kişinin şu anki birimi (açık ekip üyeliği); yoksa null. */
export async function currentUnit(db: Executor, employeeId: string): Promise<string | null> {
  const [r] = await queryRows<{ unit_id: string }>(
    db as Db,
    sql`SELECT unit_id FROM unit_memberships WHERE employee_id = ${employeeId}::uuid AND bitis IS NULL ORDER BY baslangic DESC LIMIT 1`,
  );
  return r?.unit_id ?? null;
}

/** Kişinin belirli bir gündeki birimi. */
export async function unitOn(db: Executor, employeeId: string, gun: string): Promise<string | null> {
  const [r] = await queryRows<{ unit_id: string }>(
    db as Db,
    sql`SELECT unit_id FROM unit_memberships WHERE employee_id = ${employeeId}::uuid
          AND baslangic <= ${gun}::date AND (bitis IS NULL OR bitis > ${gun}::date) LIMIT 1`,
  );
  return r?.unit_id ?? null;
}

/** Kişi genel müdür mü (şirket biriminin yöneticisi; vekalet sayılmaz: kişinin kendi kaydı korunur). */
export async function isCompanyHead(db: Executor, employeeId: string): Promise<boolean> {
  const [r] = await queryRows<{ var: boolean }>(
    db as Db,
    sql`SELECT EXISTS (SELECT 1 FROM org_units WHERE ust_birim_id IS NULL AND tur = 'SIRKET' AND yonetici_id = ${employeeId}::uuid) AS var`,
  );
  return r?.var ?? false;
}
