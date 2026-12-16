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
import { DEVICE_DELETED_CODE, DEVICE_DISABLED_CODE, EMPLOYEE_INACTIVE_CODE } from "@gtts/api";
import { queryRows, type Db } from "../db/client.js";
import { setCompany } from "../db/company.js";
import { verifyDeviceCertificate, type DeviceCa } from "./device-ca.js";
import { bearer, COMPANY_SUSPENDED, verifyCrmToken, type UserAuthOptions, type UserRole } from "./user-token.js";
import { agentVersionFromUserAgent } from "../agent/update-manifest.js";

export const AGENT_CLIENT_ID = "gtts-ajan";
export const AGENT_TOKEN_MAX_AGE = "1h";
/** Serbest uzman ajan kaydedemez (403); ajan bunu gördüğünde yeniden denemez, kişiye paneli gösterir. */
export const SERBEST_UZMAN_CODE = "SERBEST_UZMAN";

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
  platform?: "windows" | "macos" | "linux";
  /** Bağlantıdaki sertifikanın parmak izi. */
  fingerprint?: string;
  /** Ajan token'ındaki CRM rolleri: masaüstünden açılan web rotalarında (auth/device-user.ts) yetki bunlarla hesaplanır. */
  roller?: UserRole[];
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

async function agentToken(opts: AgentAuthOptions, req: FastifyRequest): Promise<{ sub: string; roller: UserRole[]; sirket: string } | null> {
  const token = bearer(req.headers.authorization);
  if (!token) return null;
  try {
    const { sub, roller, sirket } = await verifyCrmToken(opts.token, token, { maxAge: AGENT_TOKEN_MAX_AGE, azp: AGENT_CLIENT_ID });
    return { sub, roller, sirket };
  } catch {
    return null;
  }
}

/** /agent/register için: yalnızca cihaz akışı token'ı (henüz sertifika yok). */
export function requireAgentUser(db: Db, opts: AgentAuthOptions | null) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    if (!opts) return unavailable(reply);
    const agent = await agentToken(opts, req);
    if (!agent) return reply.code(401).send({ hata: "Geçerli bir ajan token'ı gerekli" });
    const { sub } = agent;
    setCompany(agent.sirket);
    const [emp] = await queryRows<AgentUser & { tur: string }>(
      db,
      sql`SELECT id AS "employeeId", crm_personel_id AS "crmPersonelId", office_id AS "officeId", calisma_turu AS tur
          FROM employees WHERE crm_personel_id = ${sub} AND aktif`,
    );
    if (!emp) return reply.code(403).send({ hata: "Kullanıcı aktif bir çalışan değil" });
    // Serbest uzman (0047_calisma_turu.sql) ve pazarlamacı (0056_pazarlama.sql) izlenmez: çalışmasını ya da
    // satışını web panelinden kendisi bildirir. Ajan ikisinde de aynı kodu görür.
    if (emp.tur === "SERBEST") {
      return reply.code(403).send({
        hata: "Serbest uzmanlar SyncHUB masaüstü uygulamasını kullanmaz; çalışmalarını web panelinden bildirir",
        kod: SERBEST_UZMAN_CODE,
      });
    }
    if (emp.tur === "PAZARLAMACI") {
      return reply.code(403).send({
        hata: "Pazarlamacılar SyncHUB masaüstü uygulamasını kullanmaz; satışlarını web panelinden bildirir",
        kod: SERBEST_UZMAN_CODE,
      });
    }
    const { tur: _, ...user } = emp;
    req.agentUser = user;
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

    // The certificate names the device, the device its company; everything after this sees only that company.
    const [owner] = await queryRows<{ sirket: string | null }>(db, sql`SELECT gtts_cihaz_sirketi(${cert.deviceId}::uuid) AS sirket`);
    if (!owner?.sirket) return reply.code(401).send({ hata: "Cihaz kayıtlı değil" });
    setCompany(owner.sirket);
    const [device] = await queryRows<
      AuthDevice & { aktif: boolean; silindi: boolean; parmakizi: string; onceki: string | null; crm: string; calisanAktif: boolean; askida: boolean }
    >(
      db,
      sql`SELECT d.id, d.employee_id AS "employeeId", d.office_id AS "officeId", d.sahiplik, d.platform, d.aktif,
                 d.silinme_zamani IS NOT NULL AS silindi,
                 d.sertifika_parmakizi AS parmakizi, d.onceki_parmakizi AS onceki,
                 e.crm_personel_id AS crm, e.aktif AS "calisanAktif",
                 c.askiya_alinma IS NOT NULL AS askida
          FROM devices d JOIN employees e ON e.id = d.employee_id JOIN companies c ON c.id = d.sirket_id
          WHERE d.id = ${cert.deviceId}`,
    );
    // Parmak izi uyuşmuyorsa cihaz yeniden kaydedilmiştir. Bir önceki sertifika, yenileme yanıtı ajana
    // ulaşmamış olabileceği için bir sonraki yenilemeye kadar kabul edilir.
    if (!device || (device.parmakizi !== cert.fingerprint && device.onceki !== cert.fingerprint)) {
      return reply.code(401).send({ hata: "Cihaz kayıtlı değil" });
    }
    // Uzaktan komutlar: sertifika cihaza ait olduğunu kanıtlar; token beklenmez (oturumu kapanmış ajan da
    // komutu alır). Komutun ulaştığı an panelde gösterilir.
    if (device.silindi) {
      await commandDelivered(db, device.id);
      return reply.code(410).send({ hata: "Cihaz yönetici tarafından silindi", kod: DEVICE_DELETED_CODE });
    }
    if (!device.aktif) {
      await commandDelivered(db, device.id);
      return reply.code(403).send({ hata: "Cihaz yönetici tarafından devre dışı bırakıldı", kod: DEVICE_DISABLED_CODE });
    }
    // Suspended company: the agent stops recording and waits, as for a disabled computer; it resumes by itself.
    if (device.askida) return reply.code(403).send({ hata: COMPANY_SUSPENDED, kod: DEVICE_DISABLED_CODE });
    // Ayrılan çalışanın bilgisayarı: ajan kimliğini silip yeniden kayda açılır (devralan ya da yeniden kuran
    // kendi hesabıyla girer). Token beklenmez: ayrılanın CRM oturumu zaten kapalıdır.
    if (!device.calisanAktif) return reply.code(403).send({ hata: "Çalışanın kaydı kapalı", kod: EMPLOYEE_INACTIVE_CODE });

    const token = await agentToken(opts, req);
    if (!token) return reply.code(401).send({ hata: "Geçerli bir ajan token'ı gerekli" });
    if (token.sub !== device.crm || token.sirket !== owner.sirket) return reply.code(403).send({ hata: "Token cihazın sahibine ait değil" });

    // Son bağlantı dakikada bir; ajan sürümü değiştiyse (güncellemeden sonra) hemen yazılır.
    const surum = agentVersionFromUserAgent(req.headers["user-agent"]);
    await db.execute(sql`
      UPDATE devices SET son_baglanti = now(), ajan_surumu = coalesce(${surum}, ajan_surumu)
      WHERE id = ${device.id}
        AND (son_baglanti IS NULL OR son_baglanti < now() - interval '1 minute' OR ajan_surumu IS DISTINCT FROM coalesce(${surum}, ajan_surumu))`);
    req.authDevice = {
      id: device.id, employeeId: device.employeeId, officeId: device.officeId, sahiplik: device.sahiplik, platform: device.platform,
      fingerprint: cert.fingerprint, roller: token.roller,
    };
  };
}

/** Devre dışı bırakma / silme komutunun cihaza ilk ulaştığı anı yazar. */
async function commandDelivered(db: Db, deviceId: string) {
  await db.execute(sql`UPDATE devices SET komut_iletildi = now() WHERE id = ${deviceId} AND komut_iletildi IS NULL`);
}
