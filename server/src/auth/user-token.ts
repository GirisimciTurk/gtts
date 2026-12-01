/**
 * CRM → Zaman Servisi kullanıcı kimliği. Şartname v2 → Güvenlik → Kimlik doğrulama.
 *
 * CRM ekranları her istekte oturumdaki kullanıcının CRM tarafından imzalanmış kısa ömürlü
 * JWT'sini `Authorization: Bearer` başlığıyla gönderir. Zaman Servisi imzayı CRM'in JWKS
 * adresinden doğrular. Sözleşme:
 *
 *   iss    CRM_ISSUER ile aynı
 *   aud    CRM_AUDIENCE (varsayılan "gtts-zaman-servisi")
 *   sub    çalışanın CRM personel numarası (employees.crm_personel_id)
 *   iat    zorunlu; token en fazla 15 dakikalık olabilir
 *   exp    zorunlu
 *   roller isteğe bağlı dizi: "IK", "SISTEM_YONETICISI"
 *
 * Yöneticilik ve ofis müdürlüğü token'dan değil, hiyerarşiden (org_units.yonetici_id,
 * offices.mudur_id) okunur. Doğrulanmamış başlıklara (X-Acting-User vb.) güvenilmez.
 */
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from "jose";
import { sql } from "drizzle-orm";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { Db } from "../db/client.js";

export const USER_ROLES = ["IK", "SISTEM_YONETICISI"] as const;
export type UserRole = (typeof USER_ROLES)[number];
export const MAX_TOKEN_AGE = "15m";

export interface UserAuthOptions {
  getKey: JWTVerifyGetKey;
  issuer: string;
  audience: string;
}

export interface AuthUser {
  employeeId: string;
  crmPersonelId: string;
  saatDilimi: string;
  roller: ReadonlySet<UserRole>;
}

declare module "fastify" {
  interface FastifyRequest {
    authUser?: AuthUser;
  }
}

export function remoteJwks(url: string): JWTVerifyGetKey {
  return createRemoteJWKSet(new URL(url), { cooldownDuration: 30_000, cacheMaxAge: 10 * 60_000 });
}

/** CRM rotaları için preHandler: token'ı doğrular ve `req.authUser`'ı doldurur. */
export function requireUser(db: Db, opts: UserAuthOptions | null) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    if (!opts) {
      return reply.code(503).send({ hata: "Kullanıcı kimlik doğrulaması yapılandırılmadı (CRM_JWKS_URL)" });
    }
    const header = req.headers.authorization;
    const token = header?.startsWith("Bearer ") ? header.slice(7).trim() : null;
    if (!token) return reply.code(401).send({ hata: "Bearer token gerekli" });

    let sub: string;
    let roller: UserRole[];
    try {
      const { payload } = await jwtVerify(token, opts.getKey, {
        issuer: opts.issuer,
        audience: opts.audience,
        requiredClaims: ["sub", "iat", "exp"],
        maxTokenAge: MAX_TOKEN_AGE,
        clockTolerance: 30,
      });
      sub = payload.sub!;
      const raw = Array.isArray(payload.roller) ? payload.roller : [];
      roller = raw.filter((r): r is UserRole => (USER_ROLES as readonly unknown[]).includes(r));
    } catch {
      return reply.code(401).send({ hata: "Geçersiz ya da süresi dolmuş token" });
    }

    const res = await db.execute(
      sql`SELECT id, saat_dilimi FROM employees WHERE crm_personel_id = ${sub} AND aktif`,
    );
    const row = res.rows[0] as { id: string; saat_dilimi: string } | undefined;
    if (!row) return reply.code(403).send({ hata: "Kullanıcı aktif bir çalışan değil" });

    req.authUser = { employeeId: row.id, crmPersonelId: sub, saatDilimi: row.saat_dilimi, roller: new Set(roller) };
  };
}
