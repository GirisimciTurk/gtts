/**
 * YALNIZCA GELİŞTİRME İÇİN. Gerçek CRM'in GTTS'e sunacağı uçların sahte bir uygulaması ve
 * Caddy'nin yerine geçen yerel bir mTLS vekili. Üretimde kullanılmaz.
 *
 * CRM (http://localhost:9000):
 *   GET  /.well-known/openid-configuration
 *   GET  /jwks                               imza anahtarları
 *   POST /oauth/device_authorization         RFC 8628 cihaz akışı başlatma
 *   GET  /device, POST /device               kullanıcının kodu girip onayladığı sayfa
 *   POST /oauth/token                        device_code, refresh_token ve client_credentials (crm-sync) grant'leri
 *   POST /dev/token                          {"sub","roller"} → CRM ekranı token'ı (curl ile denemek için)
 *
 * mTLS vekili (https://localhost:8443 → http://localhost:8080):
 *   İstemci sertifikasını cihaz CA'sına göre doğrular (verify_if_given) ve sunucuya
 *   X-Client-Cert başlığıyla base64 DER olarak iletir; Caddyfile'daki davranışın aynısı.
 *
 * Kullanıcılar: DEV_CRM_USERS="ali@sirket.test=CRM-1,ayse@sirket.test=CRM-2", şifre: DEV_CRM_PASSWORD (gtts).
 * Anahtarlar ve sertifikalar .dev/ klasöründe tutulur (git'e girmez).
 */
import "reflect-metadata";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import type { TLSSocket } from "node:tls";
import { fileURLToPath } from "node:url";
import * as x509 from "@peculiar/x509";
import { SignJWT, exportJWK, generateKeyPair, importJWK, type JWK } from "jose";

x509.cryptoProvider.set(globalThis.crypto);

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const DEV_DIR = process.env.DEV_DIR ?? path.join(ROOT, ".dev");
const CRM_PORT = Number(process.env.DEV_CRM_PORT ?? 9000);
const PROXY_PORT = Number(process.env.DEV_PROXY_PORT ?? 8443);
const UPSTREAM = new URL(process.env.DEV_UPSTREAM ?? "http://localhost:8080");
const ISSUER = `http://localhost:${CRM_PORT}`;
const AUDIENCE = "gtts-zaman-servisi";
const AGENT_CLIENT = "gtts-ajan";
const PASSWORD = process.env.DEV_CRM_PASSWORD ?? "gtts";
/** CRM servis hesabı (client credentials): /sync/employees için. */
const SYNC_CLIENT = "crm-sync";
const SYNC_SECRET = process.env.DEV_CRM_SYNC_SECRET ?? "gelistirme";
const USERS = new Map(
  (process.env.DEV_CRM_USERS ?? "ali@sirket.test=CRM-1,ayse@sirket.test=CRM-2")
    .split(",")
    .map((p) => p.split("=").map((s) => s.trim()) as [string, string]),
);

const file = (name: string) => path.join(DEV_DIR, name);
const rand = (n = 32) => randomBytes(n).toString("base64url");

// ───────────── İmza anahtarı ─────────────

async function signingKey() {
  const p = file("crm-signing-key.json");
  if (existsSync(p)) {
    const jwk = JSON.parse(await readFile(p, "utf8")) as JWK;
    const { d: _d, ...pub } = jwk;
    return { key: await importJWK(jwk, "ES256"), publicJwk: pub };
  }
  const { privateKey, publicKey } = await generateKeyPair("ES256", { extractable: true });
  const jwk = { ...(await exportJWK(privateKey)), kid: rand(8), alg: "ES256", use: "sig" };
  await writeFile(p, JSON.stringify(jwk), { mode: 0o600 });
  return { key: privateKey, publicJwk: { ...(await exportJWK(publicKey)), kid: jwk.kid, alg: "ES256", use: "sig" } };
}

// ───────────── Yerel TLS sertifikası (localhost) ─────────────

function pem(der: ArrayBuffer, label: string) {
  const b64 = Buffer.from(der).toString("base64").replace(/(.{64})/g, "$1\n");
  return `-----BEGIN ${label}-----\n${b64.trimEnd()}\n-----END ${label}-----\n`;
}

/** localhost için bir geliştirme TLS CA'sı ve sunucu sertifikası; ajan tls-ca.pem'e güvenir. */
async function tlsMaterial(): Promise<{ key: string; cert: string }> {
  if (existsSync(file("tls-localhost.pem"))) {
    return { key: await readFile(file("tls-localhost-key.pem"), "utf8"), cert: await readFile(file("tls-localhost.pem"), "utf8") };
  }
  const alg = { name: "ECDSA", namedCurve: "P-256", hash: "SHA-256" };
  const caKeys = (await crypto.subtle.generateKey(alg, true, ["sign", "verify"])) as CryptoKeyPair;
  const now = Date.now();
  const ca = await x509.X509CertificateGenerator.createSelfSigned({
    serialNumber: "01",
    name: "CN=GTTS Gelistirme TLS CA",
    notBefore: new Date(now - 60_000),
    notAfter: new Date(now + 5 * 365 * 86_400_000),
    signingAlgorithm: alg,
    keys: caKeys,
    extensions: [new x509.BasicConstraintsExtension(true, 0, true), new x509.KeyUsagesExtension(x509.KeyUsageFlags.keyCertSign, true)],
  });
  const keys = (await crypto.subtle.generateKey(alg, true, ["sign", "verify"])) as CryptoKeyPair;
  const leaf = await x509.X509CertificateGenerator.create({
    serialNumber: "02",
    subject: "CN=localhost",
    issuer: ca.subject,
    notBefore: new Date(now - 60_000),
    notAfter: new Date(now + 365 * 86_400_000),
    signingAlgorithm: alg,
    publicKey: keys.publicKey,
    signingKey: caKeys.privateKey,
    extensions: [
      new x509.BasicConstraintsExtension(false, undefined, true),
      new x509.ExtendedKeyUsageExtension(["1.3.6.1.5.5.7.3.1"]),
      new x509.SubjectAlternativeNameExtension([
        { type: "dns", value: "localhost" },
        { type: "ip", value: "127.0.0.1" },
      ]),
    ],
  });
  const key = pem(await crypto.subtle.exportKey("pkcs8", keys.privateKey), "PRIVATE KEY");
  const cert = leaf.toString("pem") + "\n";
  await writeFile(file("tls-ca.pem"), ca.toString("pem") + "\n");
  await writeFile(file("tls-localhost-key.pem"), key, { mode: 0o600 });
  await writeFile(file("tls-localhost.pem"), cert);
  return { key, cert };
}

// ───────────── Cihaz akışı (RFC 8628) ─────────────

interface DeviceGrant {
  userCode: string;
  expires: number;
  sub?: string;
  denied?: boolean;
}
const grants = new Map<string, DeviceGrant>(); // device_code → grant
const refreshTokens = new Map<string, string>(); // refresh_token → sub

function userCode() {
  const alphabet = "BCDFGHJKLMNPQRSTVWXZ";
  const pick = () => alphabet[randomBytes(1)[0]! % alphabet.length];
  return `${Array.from({ length: 4 }, pick).join("")}-${Array.from({ length: 4 }, pick).join("")}`;
}

async function readBody(req: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

function json(res: http.ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(body));
}

function html(res: http.ServerResponse, body: string) {
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(
    `<!doctype html><meta charset="utf-8"><title>GTTS geliştirme CRM'i</title>
     <body style="font-family:system-ui;max-width:28rem;margin:4rem auto">${body}</body>`,
  );
}

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);

async function main() {
  await mkdir(DEV_DIR, { recursive: true });
  const signer = await signingKey();

  const issue = (sub: string, claims: Record<string, unknown>, ttl: string) =>
    new SignJWT(claims)
      .setProtectedHeader({ alg: "ES256", kid: signer.publicJwk.kid! })
      .setIssuer(ISSUER)
      .setAudience(AUDIENCE)
      .setSubject(sub)
      .setIssuedAt()
      .setExpirationTime(ttl)
      .sign(signer.key);

  const tokenResponse = async (sub: string) => {
    const refresh = rand();
    refreshTokens.set(refresh, sub);
    return {
      access_token: await issue(sub, { azp: AGENT_CLIENT }, "1h"),
      token_type: "Bearer",
      expires_in: 3600,
      refresh_token: refresh,
    };
  };

  const crm = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", ISSUER);
    try {
      if (req.method === "GET" && url.pathname === "/.well-known/openid-configuration") {
        return json(res, 200, {
          issuer: ISSUER,
          jwks_uri: `${ISSUER}/jwks`,
          device_authorization_endpoint: `${ISSUER}/oauth/device_authorization`,
          token_endpoint: `${ISSUER}/oauth/token`,
          grant_types_supported: ["urn:ietf:params:oauth:grant-type:device_code", "refresh_token", "client_credentials"],
        });
      }
      if (req.method === "GET" && url.pathname === "/jwks") return json(res, 200, { keys: [signer.publicJwk] });

      if (req.method === "POST" && url.pathname === "/oauth/device_authorization") {
        const form = new URLSearchParams(await readBody(req));
        if (form.get("client_id") !== AGENT_CLIENT) return json(res, 400, { error: "invalid_client" });
        const deviceCode = rand();
        const code = userCode();
        grants.set(deviceCode, { userCode: code, expires: Date.now() + 600_000 });
        return json(res, 200, {
          device_code: deviceCode,
          user_code: code,
          verification_uri: `${ISSUER}/device`,
          verification_uri_complete: `${ISSUER}/device?user_code=${code}`,
          expires_in: 600,
          interval: 5,
        });
      }

      if (url.pathname === "/device") {
        if (req.method === "GET") {
          const code = esc(url.searchParams.get("user_code") ?? "");
          return html(
            res,
            `<h2>GTTS ajanı girişi</h2><p>Geliştirme CRM'i. Kullanıcılar: ${esc([...USERS.keys()].join(", "))}</p>
             <form method="post">
               <p><label>Kod<br><input name="user_code" value="${code}" required></label></p>
               <p><label>Şirket e-postası<br><input name="email" type="email" required></label></p>
               <p><label>CRM şifresi<br><input name="password" type="password" required></label></p>
               <button>Giriş yap ve cihazı onayla</button>
             </form>`,
          );
        }
        const form = new URLSearchParams(await readBody(req));
        const grant = [...grants.values()].find((g) => g.userCode === form.get("user_code")?.trim().toUpperCase());
        const sub = USERS.get(form.get("email")?.trim().toLowerCase() ?? "");
        if (!grant || grant.expires < Date.now()) return html(res, "<p>Kod geçersiz ya da süresi dolmuş.</p>");
        if (!sub || form.get("password") !== PASSWORD) return html(res, "<p>E-posta ya da şifre hatalı.</p>");
        grant.sub = sub;
        return html(res, `<p>Cihaz onaylandı (${esc(sub)}). Bu pencereyi kapatabilirsiniz.</p>`);
      }

      if (req.method === "POST" && url.pathname === "/oauth/token") {
        const form = new URLSearchParams(await readBody(req));
        const grantType = form.get("grant_type");
        if (grantType === "urn:ietf:params:oauth:grant-type:device_code") {
          const deviceCode = form.get("device_code") ?? "";
          const grant = grants.get(deviceCode);
          if (!grant || grant.expires < Date.now()) return json(res, 400, { error: "expired_token" });
          if (grant.denied) return json(res, 400, { error: "access_denied" });
          if (!grant.sub) return json(res, 400, { error: "authorization_pending" });
          grants.delete(deviceCode);
          return json(res, 200, await tokenResponse(grant.sub));
        }
        if (grantType === "refresh_token") {
          const old = form.get("refresh_token") ?? "";
          const sub = refreshTokens.get(old);
          if (!sub) return json(res, 400, { error: "invalid_grant" });
          refreshTokens.delete(old); // döndürmeli refresh token
          return json(res, 200, await tokenResponse(sub));
        }
        if (grantType === "client_credentials") {
          if (form.get("client_id") !== SYNC_CLIENT || form.get("client_secret") !== SYNC_SECRET) {
            return json(res, 401, { error: "invalid_client" });
          }
          return json(res, 200, {
            access_token: await issue(SYNC_CLIENT, { azp: SYNC_CLIENT }, "1h"),
            token_type: "Bearer",
            expires_in: 3600,
          });
        }
        return json(res, 400, { error: "unsupported_grant_type" });
      }

      if (req.method === "POST" && url.pathname === "/dev/token") {
        const body = JSON.parse((await readBody(req)) || "{}") as { sub?: string; roller?: string[] };
        if (!body.sub) return json(res, 400, { error: "sub gerekli" });
        return json(res, 200, { access_token: await issue(body.sub, { roller: body.roller ?? [] }, "10m") });
      }
      json(res, 404, { error: "not_found" });
    } catch (err) {
      console.error(err);
      json(res, 500, { error: "server_error" });
    }
  });

  // ───────────── mTLS vekili ─────────────

  const deviceCaPath = file("device-ca.pem");
  if (!existsSync(deviceCaPath)) {
    console.error(`${deviceCaPath} yok. Önce: pnpm --filter @gtts/server device-ca .dev`);
    process.exit(1);
  }
  const tls = await tlsMaterial();
  const proxy = https.createServer(
    { ...tls, ca: await readFile(deviceCaPath, "utf8"), requestCert: true, rejectUnauthorized: false },
    (req, res) => {
      const socket = req.socket as TLSSocket;
      const peer = socket.getPeerCertificate();
      const headers = { ...req.headers };
      delete headers["x-client-cert"];
      if (peer && Object.keys(peer).length > 0) {
        if (!socket.authorized) {
          res.writeHead(403).end("istemci sertifikası doğrulanamadı");
          return;
        }
        headers["x-client-cert"] = peer.raw.toString("base64");
      }
      headers.host = UPSTREAM.host;
      const upstream = http.request(
        { hostname: UPSTREAM.hostname, port: UPSTREAM.port, method: req.method, path: req.url, headers },
        (up) => {
          res.writeHead(up.statusCode ?? 502, up.headers);
          up.pipe(res);
        },
      );
      upstream.on("error", () => res.writeHead(502).end("Zaman Servisine ulaşılamadı"));
      req.pipe(upstream);
    },
  );

  crm.listen(CRM_PORT, "127.0.0.1");
  proxy.listen(PROXY_PORT, "127.0.0.1");
  console.log(`sahte CRM:  ${ISSUER}  (kullanıcılar: ${[...USERS.keys()].join(", ")}, şifre: ${PASSWORD})`);
  console.log(`mTLS vekili: https://localhost:${PROXY_PORT} → ${UPSTREAM.origin}  (ajan için TLS CA: ${file("tls-ca.pem")})`);
}

await main();
