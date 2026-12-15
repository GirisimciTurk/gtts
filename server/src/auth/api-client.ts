/**
 * Dış sistem API anahtarları. Şartname v2 → API uç noktaları → Dış sistemler.
 *
 * Anahtar biçimi `gtts_` + 32 rastgele baytın base64url karşılığı; istekte
 * `Authorization: Bearer <anahtar>`. Sunucu yalnızca SHA-256 özetini saklar ve özetle arar.
 */
import { createHash, randomBytes } from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import { sql } from "drizzle-orm";
import type { ExtReportType } from "@gtts/api";
import { queryRows, type Db } from "../db/client.js";
import { setCompany } from "../db/company.js";
import { bearer } from "./user-token.js";

export const API_KEY_PREFIX = "gtts_";

export interface ApiClientAuth {
  id: string;
  ad: string;
  birimler: string[];
  raporTurleri: Set<ExtReportType>;
  kisiBazinda: boolean;
}

declare module "fastify" {
  interface FastifyRequest {
    apiClient?: ApiClientAuth;
  }
}

export const keyDigest = (anahtar: string) => createHash("sha256").update(anahtar).digest("hex");

/** Yeni API anahtarı ve imza anahtarı. */
export function newKeys(): { apiAnahtari: string; ozet: string; onek: string; imzaAnahtari: string } {
  const apiAnahtari = API_KEY_PREFIX + randomBytes(32).toString("base64url");
  return { apiAnahtari, ozet: keyDigest(apiAnahtari), onek: apiAnahtari.slice(0, 12), imzaAnahtari: randomBytes(32).toString("base64url") };
}

/** `/ext` rotaları için preHandler: etkin istemcinin anahtarını doğrular ve `req.apiClient`'ı doldurur. */
export function requireApiClient(db: Db) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    const anahtar = bearer(req.headers.authorization);
    if (!anahtar?.startsWith(API_KEY_PREFIX)) return reply.code(401).send({ hata: "API anahtarı gerekli" });
    const [owner] = await queryRows<{ sirket: string | null }>(db, sql`SELECT gtts_api_sirketi(${keyDigest(anahtar)}) AS sirket`);
    if (!owner?.sirket) return reply.code(401).send({ hata: "API anahtarı geçersiz ya da iptal edilmiş" });
    setCompany(owner.sirket);
    const [c] = await queryRows<{ id: string; ad: string; birimler: string[]; rapor_turleri: ExtReportType[]; kisi_bazinda: boolean }>(
      db,
      sql`UPDATE api_clients SET son_kullanim = now()
          WHERE anahtar_ozeti = ${keyDigest(anahtar)} AND aktif
          RETURNING id, ad, birimler::text[] AS birimler, rapor_turleri, kisi_bazinda`,
    );
    if (!c) return reply.code(401).send({ hata: "API anahtarı geçersiz ya da iptal edilmiş" });
    req.apiClient = { id: c.id, ad: c.ad, birimler: c.birimler, raporTurleri: new Set(c.rapor_turleri), kisiBazinda: c.kisi_bazinda };
  };
}
