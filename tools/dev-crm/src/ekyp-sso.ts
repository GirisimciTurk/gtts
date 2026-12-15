/**
 * Sign-in with the EKYP account (14 Dec 2026): EKYP's OpenID Connect provider is the identity source.
 *
 * SyncHUB opens embedded in the EKYP web app (verimx7 → SyncHUB). Instead of an email + password kept
 * here, the panel and the desktop agent's device page send the browser to EKYP (authorization code flow,
 * confidential client). A browser with an open EKYP session comes back without seeing any screen; without
 * one EKYP shows its own login first. EKYP decides who may enter at all (verimx7 access: the owner and
 * accounts granted from the EKYP panel); SyncHUB decides what the person sees: the verified EKYP email is
 * matched to an ACTIVE SyncHUB employee with the same email (case-insensitive), exactly like the password
 * login matched it. No match → no entry. Roles and permissions keep coming from SyncHUB (Personnel,
 * Permissions screens); EKYP grants nothing inside SyncHUB.
 *
 * The Time Service is unchanged: it still trusts only this gateway's signing key (CRM_ISSUER / JWKS), and
 * tokens are still minted per request for the person in the session. The EKYP ID token never reaches it.
 *
 * Environment (all four or none; none = the old password login):
 *   EKYP_SSO_ISSUER              EKYP's issuer (discovery: <issuer>/.well-known/openid-configuration),
 *                                e.g. https://api.ekyp.tr/oidc
 *   EKYP_SSO_CLIENT_ID           SyncHUB's client ID at EKYP (EKYP: OIDC_SYNCHUB_CLIENT_ID)
 *   EKYP_SSO_CLIENT_SECRET_FILE  file holding the client secret (EKYP: OIDC_SYNCHUB_CLIENT_SECRET)
 *   EKYP_SSO_WEB_ORIGIN          origin of the EKYP web app (https://ekyp.tr): the only page allowed to frame
 *                                the panel and the only one told about a sign-out
 *   EKYP_SSO_ADMIN_ORIGIN        optional: origin of the EKYP admin panel (https://admin.ekyp.tr). The panel may
 *                                then also be framed and opened from there: /panel/sso/giris?kaynak=admin signs
 *                                in on the admin panel's own authorization screen, with the admin session.
 * The redirect URI is fixed: <DEV_CRM_ISSUER>/panel/sso/donus (register it at EKYP exactly like this).
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import type http from "node:http";
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from "jose";

export interface EkypSsoConfig {
  issuer: string;
  clientId: string;
  clientSecret: string;
  /** Origin of the EKYP web app (frame-ancestors, sign-out message target). */
  webOrigin: string;
  /** Origin of the EKYP admin panel; null when SyncHUB is not opened from there. */
  adminOrigin?: string | null;
  /** <gateway>/panel/sso/donus */
  redirectUri: string;
}

/** Reads EKYP_SSO_*; null when none is set. Throws when only some are set or a value is invalid. */
export function ekypSsoConfigFromEnv(env: NodeJS.ProcessEnv, gatewayIssuer: string): EkypSsoConfig | null {
  const names = ["EKYP_SSO_ISSUER", "EKYP_SSO_CLIENT_ID", "EKYP_SSO_CLIENT_SECRET_FILE", "EKYP_SSO_WEB_ORIGIN"] as const;
  const set = names.filter((n) => env[n]?.trim());
  const adminOrigin = env.EKYP_SSO_ADMIN_ORIGIN?.trim().replace(/\/$/, "") || null;
  if (set.length === 0) {
    if (adminOrigin) throw new Error(`EKYP sign-in: EKYP_SSO_ADMIN_ORIGIN needs ${names.join(", ")}`);
    return null;
  }
  if (set.length !== names.length) throw new Error(`EKYP sign-in: ${names.join(", ")} must be set together`);
  const issuer = env.EKYP_SSO_ISSUER!.trim().replace(/\/$/, "");
  const webOrigin = env.EKYP_SSO_WEB_ORIGIN!.trim().replace(/\/$/, "");
  for (const [name, value] of [["EKYP_SSO_ISSUER", issuer], ["EKYP_SSO_WEB_ORIGIN", webOrigin]] as const) {
    if (!secureUrl(value)) throw new Error(`EKYP sign-in: ${name} must be an https URL (http only on localhost)`);
  }
  if (new URL(webOrigin).origin !== webOrigin) throw new Error("EKYP sign-in: EKYP_SSO_WEB_ORIGIN must be an origin (no path)");
  if (adminOrigin && (!secureUrl(adminOrigin) || new URL(adminOrigin).origin !== adminOrigin)) {
    throw new Error("EKYP sign-in: EKYP_SSO_ADMIN_ORIGIN must be an https origin (http only on localhost, no path)");
  }
  const clientSecret = readFileSync(env.EKYP_SSO_CLIENT_SECRET_FILE!.trim(), "utf8").trim();
  if (clientSecret.length < 32) throw new Error("EKYP sign-in: the client secret must be at least 32 characters");
  return { issuer, clientId: env.EKYP_SSO_CLIENT_ID!.trim(), clientSecret, webOrigin, adminOrigin, redirectUri: `${gatewayIssuer}/panel/sso/donus` };
}

function secureUrl(value: string): boolean {
  try {
    const u = new URL(value);
    const local = u.hostname === "localhost" || u.hostname === "127.0.0.1";
    return u.protocol === "https:" || (u.protocol === "http:" && local);
  } catch {
    return false;
  }
}

/** What the sign-in was started for: the panel, or approving a desktop agent's device code. */
export type SsoPurpose = { kind: "panel" } | { kind: "device"; deviceCode: string };

/** Which EKYP app the browser comes from: the web app or the admin panel (each has its own EKYP session). */
export type SsoSource = "web" | "admin";

/** A failed sign-in: the message is shown to the person (Turkish), status is the HTTP status. */
export class SsoError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

interface PendingSignIn {
  nonce: string;
  purpose: SsoPurpose;
  expires: number;
}

interface Discovery {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
}

/** The sign-in state lives in a cookie bound to the browser that started it (login CSRF). */
export const STATE_COOKIE = "gtts_sso";
const STATE_TTL_MS = 10 * 60_000;
const DISCOVERY_TTL_MS = 60 * 60_000;

export const SSO_MESSAGES = {
  failed: "EKYP ile giriş tamamlanamadı. Sayfayı yenileyip yeniden dene.",
  expired: "Girişin süresi doldu ya da giriş başka bir pencerede başladı. Yeniden dene.",
  noEmail: "EKYP hesabının e-posta adresi doğrulanmamış; önce EKYP'de e-postanı doğrula.",
  notEmployee:
    "Bu EKYP hesabı SyncHUB'da personel olarak kayıtlı değil. Yöneticinden seni Personel ekranından EKYP e-postanla eklemesini iste.",
  noCompany: "Önce SyncHUB'ı EKYP'den (Araçlar) bir kez aç ve nasıl kullanacağını seç: şirket kur, davetle katıl ya da tek başına kullan. Sonra kodu yeniden gir.",
  unreachable: "EKYP'ye ulaşılamadı; biraz sonra yeniden dene.",
} as const;

const same = (a: string, b: string) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

export class EkypSso {
  private readonly pending = new Map<string, PendingSignIn>();
  private discovery: { doc: Discovery; keys: JWTVerifyGetKey; at: number } | null = null;
  private readonly secure: boolean;
  private readonly statePath: string;

  constructor(
    readonly cfg: EkypSsoConfig,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {
    this.secure = cfg.redirectUri.startsWith("https://");
    this.statePath = new URL(cfg.redirectUri).pathname.replace(/\/donus$/, "");
    setInterval(() => {
      const now = Date.now();
      for (const [k, v] of this.pending) if (v.expires < now) this.pending.delete(k);
    }, 60_000).unref();
  }

  private async meta(): Promise<{ doc: Discovery; keys: JWTVerifyGetKey }> {
    if (this.discovery && Date.now() - this.discovery.at < DISCOVERY_TTL_MS) return this.discovery;
    let doc: Discovery;
    try {
      const res = await this.fetchImpl(`${this.cfg.issuer}/.well-known/openid-configuration`);
      if (!res.ok) throw new Error(`discovery ${res.status}`);
      doc = (await res.json()) as Discovery;
    } catch (err) {
      console.error(`EKYP discovery failed: ${err instanceof Error ? err.message : err}`);
      throw new SsoError(SSO_MESSAGES.unreachable, 502);
    }
    if (doc.issuer !== this.cfg.issuer) {
      console.error(`EKYP discovery issuer ${doc.issuer} differs from EKYP_SSO_ISSUER ${this.cfg.issuer}`);
      throw new SsoError(SSO_MESSAGES.failed, 502);
    }
    this.discovery = { doc, keys: createRemoteJWKSet(new URL(doc.jwks_uri)), at: Date.now() };
    return this.discovery;
  }

  /** Starts a sign-in: where to send the browser and the state cookie to set. */
  async begin(purpose: SsoPurpose, source: SsoSource = "web"): Promise<{ location: string; cookie: string }> {
    const { doc } = await this.meta();
    const state = randomBytes(24).toString("base64url");
    const nonce = randomBytes(24).toString("base64url");
    this.pending.set(state, { nonce, purpose, expires: Date.now() + STATE_TTL_MS });
    // Same provider and client either way; only the screen that mints the code differs.
    const target = new URL(
      source === "admin" && this.cfg.adminOrigin ? `${this.cfg.adminOrigin}/oidc/authorize` : doc.authorization_endpoint,
    );
    target.search = new URLSearchParams({
      client_id: this.cfg.clientId,
      redirect_uri: this.cfg.redirectUri,
      response_type: "code",
      scope: "openid profile email",
      state,
      nonce,
    }).toString();
    // Lax: the browser comes back with a top-level (or same-site frame) navigation from EKYP.
    const cookie = `${STATE_COOKIE}=${state}; Path=${this.statePath}; HttpOnly; SameSite=Lax; Max-Age=${STATE_TTL_MS / 1000}${this.secure ? "; Secure" : ""}`;
    return { location: target.href, cookie };
  }

  /** Clears the state cookie (set on every callback response). */
  clearStateCookie(): string {
    return `${STATE_COOKIE}=; Path=${this.statePath}; HttpOnly; SameSite=Lax; Max-Age=0${this.secure ? "; Secure" : ""}`;
  }

  /**
   * Completes the sign-in at the redirect URI: the state must match the cookie of the browser that began
   * it, the code is exchanged with the client secret and the ID token is verified (signature via EKYP's
   * JWKS, issuer, audience, nonce, expiry). Returns the purpose and the verified email.
   */
  async finish(req: http.IncomingMessage, url: URL): Promise<{ purpose: SsoPurpose; email: string; name: string | null }> {
    const state = url.searchParams.get("state") ?? "";
    const cookieState = new RegExp(`(?:^|;\\s*)${STATE_COOKIE}=([A-Za-z0-9_-]+)`).exec(req.headers.cookie ?? "")?.[1] ?? "";
    const pending = state ? this.pending.get(state) : undefined;
    if (!pending || !cookieState || !same(state, cookieState) || pending.expires < Date.now()) {
      throw new SsoError(SSO_MESSAGES.expired, 400);
    }
    this.pending.delete(state);
    if (url.searchParams.get("error")) throw new SsoError(SSO_MESSAGES.failed, 403);
    const code = url.searchParams.get("code");
    if (!code) throw new SsoError(SSO_MESSAGES.failed, 400);

    const { doc, keys } = await this.meta();
    let idToken: string;
    try {
      const res = await this.fetchImpl(doc.token_endpoint, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          authorization: `Basic ${Buffer.from(`${encodeURIComponent(this.cfg.clientId)}:${encodeURIComponent(this.cfg.clientSecret)}`).toString("base64")}`,
        },
        body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: this.cfg.redirectUri }).toString(),
      });
      if (!res.ok) {
        console.error(`EKYP token exchange failed: ${res.status}`);
        throw new SsoError(SSO_MESSAGES.failed, 502);
      }
      const body = (await res.json()) as { id_token?: unknown };
      if (typeof body.id_token !== "string") throw new SsoError(SSO_MESSAGES.failed, 502);
      idToken = body.id_token;
    } catch (err) {
      if (err instanceof SsoError) throw err;
      console.error(`EKYP token exchange failed: ${err instanceof Error ? err.message : err}`);
      throw new SsoError(SSO_MESSAGES.unreachable, 502);
    }

    let claims: Record<string, unknown>;
    try {
      ({ payload: claims } = await jwtVerify(idToken, keys, {
        issuer: this.cfg.issuer,
        audience: this.cfg.clientId,
        algorithms: ["RS256"],
        requiredClaims: ["sub", "iat", "exp"],
        clockTolerance: 30,
      }));
    } catch (err) {
      console.error(`EKYP ID token rejected: ${err instanceof Error ? err.message : err}`);
      throw new SsoError(SSO_MESSAGES.failed, 502);
    }
    if (typeof claims.nonce !== "string" || !same(claims.nonce, pending.nonce)) throw new SsoError(SSO_MESSAGES.failed, 400);
    if (claims.email_verified !== true || typeof claims.email !== "string" || !claims.email) {
      throw new SsoError(SSO_MESSAGES.noEmail, 403);
    }
    return { purpose: pending.purpose, email: claims.email.trim().toLowerCase(), name: typeof claims.name === "string" ? claims.name : null };
  }
}
