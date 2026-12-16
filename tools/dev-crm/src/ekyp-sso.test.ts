import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { SignJWT, exportJWK, generateKeyPair, type CryptoKey } from "jose";
import { EkypSso, SSO_MESSAGES, STATE_COOKIE, SsoError, ekypSsoConfigFromEnv } from "./ekyp-sso.js";

const SECRET = "s".repeat(40);
const CLIENT = "synchub";
const GATEWAY = "http://localhost:9100";

/** A fake EKYP provider: discovery, JWKS and a token endpoint that returns whatever ID token the test sets. */
let server: http.Server;
let issuer = "";
let key: CryptoKey;
let nextClaims: Record<string, unknown> = {};
let nextAudience = CLIENT;
let lastTokenAuth = "";

before(async () => {
  const pair = await generateKeyPair("RS256");
  key = pair.privateKey;
  const jwk = { ...(await exportJWK(pair.publicKey)), kid: "k1", alg: "RS256", use: "sig" };
  server = http.createServer((req, res) => {
    const send = (body: unknown) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
    if (req.url === "/oidc/.well-known/openid-configuration") {
      return send({ issuer, authorization_endpoint: "http://localhost:5173/oidc/authorize", token_endpoint: `${issuer}/token`, jwks_uri: `${issuer}/jwks` });
    }
    if (req.url === "/oidc/jwks") return send({ keys: [jwk] });
    if (req.url === "/oidc/token") {
      lastTokenAuth = req.headers.authorization ?? "";
      void new SignJWT(nextClaims)
        .setProtectedHeader({ alg: "RS256", kid: "k1" })
        .setIssuer(issuer)
        .setAudience(nextAudience)
        .setSubject("ekyp-user-1")
        .setIssuedAt()
        .setExpirationTime("5m")
        .sign(key)
        .then((id_token) => send({ id_token, access_token: "x", token_type: "Bearer" }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  issuer = `http://localhost:${(server.address() as AddressInfo).port}/oidc`;
});
after(() => server.close());

function sso(): EkypSso {
  return new EkypSso({ issuer, clientId: CLIENT, clientSecret: SECRET, webOrigin: "http://localhost:5173", redirectUri: `${GATEWAY}/panel/sso/donus` });
}

/** Starts a sign-in and returns the state, nonce and the cookie header the browser would send back. */
async function start(s: EkypSso) {
  const { location, cookie } = await s.begin({ kind: "panel", source: "web" });
  const q = new URL(location).searchParams;
  return { state: q.get("state")!, nonce: q.get("nonce")!, cookie: cookie.split(";")[0]!, q };
}

const callback = (state: string, cookie: string, code = "c1") =>
  [{ headers: { cookie } } as http.IncomingMessage, new URL(`${GATEWAY}/panel/sso/donus?code=${code}&state=${state}`)] as const;

describe("EKYP sign-in", () => {
  it("sends the browser to EKYP with the client, the fixed redirect URI, state and nonce", async () => {
    const { q, cookie } = await start(sso());
    assert.equal(q.get("client_id"), CLIENT);
    assert.equal(q.get("redirect_uri"), `${GATEWAY}/panel/sso/donus`);
    assert.equal(q.get("response_type"), "code");
    assert.equal(q.get("scope"), "openid profile email");
    assert.ok(cookie.startsWith(`${STATE_COOKIE}=${q.get("state")}`));
  });

  it("uses the admin panel's authorization screen only when opened from there and configured", async () => {
    const cfg = { issuer, clientId: CLIENT, clientSecret: SECRET, webOrigin: "http://localhost:5173", redirectUri: `${GATEWAY}/panel/sso/donus` };
    const at = async (s: EkypSso, source?: "web" | "admin") => {
      const u = new URL((await s.begin({ kind: "panel", source: source ?? "web" }, source)).location);
      return `${u.origin}${u.pathname}`;
    };
    const withAdmin = new EkypSso({ ...cfg, adminOrigin: "http://localhost:5174" });
    assert.equal(await at(withAdmin), "http://localhost:5173/oidc/authorize");
    assert.equal(await at(withAdmin, "admin"), "http://localhost:5174/oidc/authorize");
    assert.equal(await at(new EkypSso(cfg), "admin"), "http://localhost:5173/oidc/authorize");
  });

  it("accepts a verified email from a valid ID token and authenticates with the client secret", async () => {
    const s = sso();
    const { state, nonce, cookie } = await start(s);
    nextAudience = CLIENT;
    nextClaims = { nonce, email: "Ayse@Example.com", email_verified: true, name: "Ayşe" };
    const r = await s.finish(...callback(state, cookie));
    assert.deepEqual(r, { purpose: { kind: "panel", source: "web" }, email: "ayse@example.com", name: "Ayşe" });
    assert.equal(lastTokenAuth, `Basic ${Buffer.from(`${CLIENT}:${SECRET}`).toString("base64")}`);
    // The state is single use.
    await assert.rejects(s.finish(...callback(state, cookie)), (e: unknown) => e instanceof SsoError && e.message === SSO_MESSAGES.expired);
  });

  it("refuses a callback whose state is not this browser's (login CSRF)", async () => {
    const s = sso();
    const a = await start(s);
    const b = await start(s);
    await assert.rejects(s.finish(...callback(a.state, b.cookie)), (e: unknown) => e instanceof SsoError && e.status === 400);
  });

  it("refuses a wrong nonce, another client's token and an unverified email", async () => {
    const s = sso();
    let x = await start(s);
    nextAudience = CLIENT;
    nextClaims = { nonce: "other", email: "a@b.c", email_verified: true };
    await assert.rejects(s.finish(...callback(x.state, x.cookie)), SsoError);

    x = await start(s);
    nextAudience = "verimx7";
    nextClaims = { nonce: x.nonce, email: "a@b.c", email_verified: true };
    await assert.rejects(s.finish(...callback(x.state, x.cookie)), SsoError);

    x = await start(s);
    nextAudience = CLIENT;
    nextClaims = { nonce: x.nonce, email: "a@b.c", email_verified: false };
    await assert.rejects(s.finish(...callback(x.state, x.cookie)), (e: unknown) => e instanceof SsoError && e.message === SSO_MESSAGES.noEmail);
  });
});

describe("EKYP sign-in configuration", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "ekyp-sso-"));
  const secretFile = path.join(dir, "secret");
  writeFileSync(secretFile, `${SECRET}\n`);
  const full = {
    EKYP_SSO_ISSUER: "https://api.ekyp.tr/oidc/",
    EKYP_SSO_CLIENT_ID: CLIENT,
    EKYP_SSO_CLIENT_SECRET_FILE: secretFile,
    EKYP_SSO_WEB_ORIGIN: "https://ekyp.tr",
  };

  it("is off when nothing is set and reads all four together", () => {
    assert.equal(ekypSsoConfigFromEnv({}, GATEWAY), null);
    assert.deepEqual(ekypSsoConfigFromEnv(full, "https://synchub.ekyp.tr/deneme-crm"), {
      issuer: "https://api.ekyp.tr/oidc",
      clientId: CLIENT,
      clientSecret: SECRET,
      webOrigin: "https://ekyp.tr",
      adminOrigin: null,
      redirectUri: "https://synchub.ekyp.tr/deneme-crm/panel/sso/donus",
    });
    assert.equal(ekypSsoConfigFromEnv({ ...full, EKYP_SSO_ADMIN_ORIGIN: "https://admin.ekyp.tr/" }, GATEWAY)?.adminOrigin, "https://admin.ekyp.tr");
  });

  it("refuses partial settings, plain http off localhost, a path in the origin and a short secret", () => {
    assert.throws(() => ekypSsoConfigFromEnv({ EKYP_SSO_ISSUER: full.EKYP_SSO_ISSUER }, GATEWAY));
    assert.throws(() => ekypSsoConfigFromEnv({ ...full, EKYP_SSO_ISSUER: "http://api.ekyp.tr/oidc" }, GATEWAY));
    assert.throws(() => ekypSsoConfigFromEnv({ ...full, EKYP_SSO_WEB_ORIGIN: "https://ekyp.tr/x" }, GATEWAY));
    assert.throws(() => ekypSsoConfigFromEnv({ ...full, EKYP_SSO_ADMIN_ORIGIN: "http://admin.ekyp.tr" }, GATEWAY));
    assert.throws(() => ekypSsoConfigFromEnv({ ...full, EKYP_SSO_ADMIN_ORIGIN: "https://admin.ekyp.tr/x" }, GATEWAY));
    assert.throws(() => ekypSsoConfigFromEnv({ EKYP_SSO_ADMIN_ORIGIN: "https://admin.ekyp.tr" }, GATEWAY));
    const short = path.join(dir, "short");
    writeFileSync(short, "kisa");
    assert.throws(() => ekypSsoConfigFromEnv({ ...full, EKYP_SSO_CLIENT_SECRET_FILE: short }, GATEWAY));
  });
});
