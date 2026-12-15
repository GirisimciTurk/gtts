/**
 * CRM servis hesabı: OAuth2 client credentials ile alınan token yalnızca kullanıcı bağlamı olmayan
 * sunucu-sunucu çağrılarında (`/sync/employees`) geçerlidir ve kişi verisi okuyamaz.
 * Şartname v2 → Güvenlik → Kimlik doğrulama → Servis hesabı.
 *
 * Sözleşme: iss = CRM_ISSUER, aud = CRM_AUDIENCE, azp = CRM_SYNC_CLIENT_ID (varsayılan "crm-sync"),
 * iat ve exp zorunlu, en fazla 1 saat.
 */
import type { FastifyReply, FastifyRequest } from "fastify";
import { HOME_COMPANY, setCompany } from "../db/company.js";
import { DEFAULT_SYNC_CLIENT_ID, bearer, verifyCrmToken, type UserAuthOptions } from "./user-token.js";

export const SERVICE_TOKEN_MAX_AGE = "1h";

export function requireService(opts: UserAuthOptions | null) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    if (!opts) return reply.code(503).send({ hata: "Servis kimlik doğrulaması yapılandırılmadı (CRM_JWKS_URL)" });
    const token = bearer(req.headers.authorization);
    if (!token) return reply.code(401).send({ hata: "Bearer token gerekli" });
    try {
      await verifyCrmToken(opts, token, { maxAge: SERVICE_TOKEN_MAX_AGE, azp: opts.syncClientId ?? DEFAULT_SYNC_CLIENT_ID });
      // CRM sync and the people list belong to the first company; /platform routes choose theirs themselves.
      setCompany(HOME_COMPANY);
    } catch {
      return reply.code(401).send({ hata: "Geçerli bir CRM servis hesabı token'ı gerekli" });
    }
  };
}
