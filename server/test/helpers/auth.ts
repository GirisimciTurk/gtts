/**
 * Testlerde CRM (JWKS + token) ve cihaz kaydı. Gerçek akışla aynı: anahtar çifti üretilir,
 * CSR /agent/register'a gönderilir, dönen sertifika vekil başlığıyla iletilir.
 */
import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair, type CryptoKey } from "jose";
import type { buildApp } from "../../src/app.js";
import type { AgentAuthOptions } from "../../src/auth/agent-auth.js";
import { createDeviceCa, loadDeviceCa } from "../../src/auth/device-ca.js";
import type { UserAuthOptions } from "../../src/auth/user-token.js";
import { x509 } from "../../src/auth/x509.js";

export const ISSUER = "https://crm.test";
export const AUDIENCE = "gtts-zaman-servisi";
export const CERT_HEADER = "x-client-cert";

type App = Awaited<ReturnType<typeof buildApp>>;

export interface TestAuth {
  userAuth: UserAuthOptions;
  agentAuth: AgentAuthOptions;
  /** CRM ekranı token'ı (en fazla 15 dk). */
  userToken(sub: string, claims?: Record<string, unknown>, opts?: { aud?: string; ttl?: string }): Promise<string>;
  /** Ajanın cihaz akışı token'ı (azp = gtts-ajan, 1 saat). */
  agentToken(sub: string, claims?: Record<string, unknown>): Promise<string>;
  /** CRM servis hesabı token'ı (client credentials, azp = crm-sync). */
  serviceToken(claims?: Record<string, unknown>): Promise<string>;
}

export async function createTestAuth(): Promise<TestAuth> {
  const keys = await generateKeyPair("ES256");
  const jwk = { ...(await exportJWK(keys.publicKey)), alg: "ES256", kid: "test" };
  const userAuth = { getKey: createLocalJWKSet({ keys: [jwk] }), issuer: ISSUER, audience: AUDIENCE };
  const { certPem, keyPem } = await createDeviceCa("Test Cihaz CA");
  const ca = await loadDeviceCa(certPem, keyPem);

  const sign = (key: CryptoKey, sub: string, claims: Record<string, unknown>, aud: string, ttl: string) =>
    new SignJWT(claims)
      .setProtectedHeader({ alg: "ES256", kid: "test" })
      .setSubject(sub)
      .setIssuer(ISSUER)
      .setAudience(aud)
      .setIssuedAt()
      .setExpirationTime(ttl)
      .sign(key);

  return {
    userAuth,
    agentAuth: { ca, clientCertHeader: CERT_HEADER, token: userAuth },
    userToken: (sub, claims = {}, opts = {}) => sign(keys.privateKey, sub, claims, opts.aud ?? AUDIENCE, opts.ttl ?? "5m"),
    agentToken: (sub, claims = {}) => sign(keys.privateKey, sub, { azp: "gtts-ajan", ...claims }, AUDIENCE, "1h"),
    serviceToken: (claims = {}) => sign(keys.privateKey, "crm-sync", { azp: "crm-sync", ...claims }, AUDIENCE, "30m"),
  };
}

export async function makeCsr(): Promise<string> {
  const keys = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const csr = await x509.Pkcs10CertificateRequestGenerator.create({
    name: "CN=gtts-ajan",
    keys,
    signingAlgorithm: { name: "ECDSA", hash: "SHA-256" },
  });
  return csr.toString("pem");
}

/** Vekilin ileteceği başlık değeri: sertifikanın base64 DER hali. */
export function certHeaderValue(certPem: string): string {
  return Buffer.from(new x509.X509Certificate(certPem).rawData).toString("base64");
}

export interface RegisteredDevice {
  deviceId: string;
  /** /agent/* çağrıları için başlıklar: istemci sertifikası + ajan token'ı. */
  headers: Record<string, string>;
}

export async function registerDevice(
  app: App,
  auth: TestAuth,
  crmPersonelId: string,
  body: Partial<{ platform: string; sahiplik: string; cihaz_adi: string }> = {},
): Promise<RegisteredDevice> {
  const token = await auth.agentToken(crmPersonelId);
  const res = await app.inject({
    method: "POST",
    url: "/api/v1/agent/register",
    headers: { authorization: `Bearer ${token}` },
    payload: { csr: await makeCsr(), platform: "linux", sahiplik: "SIRKET", ...body },
  });
  if (res.statusCode !== 201) throw new Error(`kayıt başarısız: ${res.statusCode} ${res.body}`);
  const { device_id, sertifika } = res.json() as { device_id: string; sertifika: string };
  return {
    deviceId: device_id,
    headers: { authorization: `Bearer ${token}`, [CERT_HEADER]: certHeaderValue(sertifika) },
  };
}
