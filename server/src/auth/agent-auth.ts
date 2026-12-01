/**
 * Ajan kimlik doğrulaması: cihaz sertifikası (mTLS) + kısa ömürlü OIDC erişim token'ı.
 * Şartname v2 → Güvenlik → Kimlik doğrulama → Ajan.
 *
 * TLS istemci doğrulamasını ters vekil (Caddy) yapar ve sertifikayı base64 DER olarak
 * `CLIENT_CERT_HEADER` başlığıyla iletir. Vekil bu başlığı istemciden gelen istekten siler;
 * Zaman Servisinin portu vekil dışında hiçbir yere açılmamalıdır. Sunucu sertifikayı yine de
 * cihaz CA'sına göre doğrular, parmak izini kayıtlı olanla karşılaştırır ve cihazın aktif
 * olduğuna bakar: cihaz devre dışı bırakılınca sertifikası hemen geçersiz olur.
 *
 * Token, cihaz akışıyla (OAuth2 device authorization grant) CRM'den alınır:
 * `azp` = "gtts-ajan", en fazla 1 saatlik, `sub` cihazın sahibi olan çalışan olmalıdır.
 */
import { sql } from "drizzle-orm";
import type { FastifyReply, FastifyRequest } from "fastify";
import { queryRows, type Db } from "../db/client.js";
import { verifyDeviceCertificate, type DeviceCa } from "./device-ca.js";
import { bearer, verifyCrmToken, type UserAuthOptions } from "./user-token.js";

export const AGENT_CLIENT_ID = "gtts-ajan";
export const AGENT_TOKEN_MAX_AGE = "1h";

export interface AgentAuthOptions {
  ca: DeviceCa;
  /** Vekilin istemci sertifikasını ilettiği başlık (küçük harf), ör. "x-client-cert". */
  clientCertHeader: string;
  token: UserAuthOptions;
}

export interface AuthDevice {
  id: string;
  employeeId: string;
  officeId: number | null;
  sahiplik: "SIRKET" | "KISISEL";
  /** Bağlantıdaki sertifikanın parmak izi. */
  fingerprint?: string;
}

export interface AgentUser {
  employeeId: string;
  crmPersonelId: string;
  officeId: number | null;
}

declare module "fastify" {
  interface FastifyRequest {
    authDevice?: AuthDevice;
    agentUser?: AgentUser;
  }
}

const unavailable = (reply: FastifyReply) =>
  reply.code(503).send({ hata: "Ajan kimlik doğrulaması yapılandırılmadı (DEVICE_CA_*, CLIENT_CERT_HEADER, CRM_JWKS_URL)" });

async function agentToken(opts: AgentAuthOptions, req: FastifyRequest): Promise<string | null> {
  const token = bearer(req.headers.authorization);
  if (!token) return null;
  try {
    return (await verifyCrmToken(opts.token, token, { maxAge: AGENT_TOKEN_MAX_AGE, azp: AGENT_CLIENT_ID })).sub;
  } catch {
    return null;
  }
}

/** /agent/register için: yalnızca cihaz akışı token'ı (henüz sertifika yok). */
export function requireAgentUser(db: Db, opts: AgentAuthOptions | null) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    if (!opts) return unavailable(reply);
    const sub = await agentToken(opts, req);
    if (!sub) return reply.code(401).send({ hata: "Geçerli bir ajan token'ı gerekli" });
    const [emp] = await queryRows<AgentUser>(
      db,
      sql`SELECT id AS "employeeId", crm_personel_id AS "crmPersonelId", office_id AS "officeId"
          FROM employees WHERE crm_personel_id = ${sub} AND aktif`,
    );
    if (!emp) return reply.code(403).send({ hata: "Kullanıcı aktif bir çalışan değil" });
    req.agentUser = emp;
  };
}

/** Kayıtlı cihazların bütün uç noktaları için: sertifika + token, ikisi de aynı çalışana ait olmalı. */
export function requireDevice(db: Db, opts: AgentAuthOptions | null) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    if (!opts) return unavailable(reply);
    const raw = req.headers[opts.clientCertHeader];
    const value = Array.isArray(raw) ? raw[0] : raw;
    if (!value) return reply.code(401).send({ hata: "Cihaz sertifikası gerekli" });

    const der = Buffer.from(value, "base64");
    const cert = await verifyDeviceCertificate(opts.ca, new Uint8Array(der));
    if (!cert) return reply.code(401).send({ hata: "Cihaz sertifikası geçersiz" });

    const [device] = await queryRows<AuthDevice & { aktif: boolean; parmakizi: string; onceki: string | null; crm: string; calisanAktif: boolean }>(
      db,
      sql`SELECT d.id, d.employee_id AS "employeeId", d.office_id AS "officeId", d.sahiplik, d.aktif,
                 d.sertifika_parmakizi AS parmakizi, d.onceki_parmakizi AS onceki,
                 e.crm_personel_id AS crm, e.aktif AS "calisanAktif"
          FROM devices d JOIN employees e ON e.id = d.employee_id
          WHERE d.id = ${cert.deviceId}`,
    );
    // Parmak izi uyuşmuyorsa cihaz yeniden kaydedilmiştir. Bir önceki sertifika, yenileme yanıtı ajana
    // ulaşmamış olabileceği için bir sonraki yenilemeye kadar kabul edilir.
    if (!device || (device.parmakizi !== cert.fingerprint && device.onceki !== cert.fingerprint)) {
      return reply.code(401).send({ hata: "Cihaz kayıtlı değil" });
    }
    if (!device.aktif || !device.calisanAktif) return reply.code(403).send({ hata: "Cihaz devre dışı" });

    const sub = await agentToken(opts, req);
    if (!sub) return reply.code(401).send({ hata: "Geçerli bir ajan token'ı gerekli" });
    if (sub !== device.crm) return reply.code(403).send({ hata: "Token cihazın sahibine ait değil" });

    req.authDevice = { id: device.id, employeeId: device.employeeId, officeId: device.officeId, sahiplik: device.sahiplik, fingerprint: cert.fingerprint };
  };
}
