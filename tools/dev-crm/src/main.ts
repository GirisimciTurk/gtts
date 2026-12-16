/**
 * Gerçek CRM'in SyncHUB'a sunacağı uçların sahte bir uygulaması. İki kipte çalışır:
 *
 * Geliştirme (varsayılan): http://localhost:9000, kullanıcılar DEV_CRM_USERS'tan, yanında Caddy'nin
 * yerine geçen yerel bir mTLS vekili.
 *
 * Deneme sunucusu (README → Deneme ortamı): gerçek CRM bağlanana kadar pilot sunucuda ürünü denemek
 * için. DEV_CRM_ISSUER (ör. https://gtts.sirket.com/deneme-crm, Caddy önekini siler),
 * DEV_CRM_HOST=0.0.0.0, DEV_CRM_PROXY=0, DEV_CRM_DEV_TOKEN=0, kullanıcılar ve organizasyon
 * DEV_CRM_DATA_FILE'dan (deploy/deneme/deneme-crm.example.json). Herkes kişiye özel şifresiyle girer
 * (2026-12-05: ortak deneme şifresi kalktı): yönetici işe alırken ya da sonradan geçici şifre verir, kişi
 * panelde değiştirir (passwords.ts); kimse giremiyorsa operatör konteynerde src/sifre.ts ile verir.
 * Ortak şifre (DEV_CRM_PASSWORD[_FILE], isteğe bağlı) yalnızca yerel geliştirmede geçer; deneme sunucusunda
 * geçiş süresince DENEME_ORTAK_SIFRE_GECIS=1 ile kişiye özel şifresi olmayan hesaplar onunla girebilir
 * (açılışta ve kişi listesi ilk geldiğinde kaç hesabın şifresiz olduğu uyarı olarak yazılır).
 * DEV_CRM_API_URL verilirse ilk açılışta (bir kez) ofisleri, birimleri ve personeli Zaman Servisine
 * aktarır; sonra personel SyncHUB'da yönetilir ve giriş için kişi listesi SyncHUB'dan (GET /sync/people)
 * alınır. /panel altında deneme panelini sunar (Bugünüm, Ekip, Yönetim…).
 * Gerçek CRM bağlanınca kaldırılır.
 *
 * Uçlar:
 *   GET  /.well-known/openid-configuration
 *   GET  /jwks                               imza anahtarları
 *   POST /oauth/device_authorization         RFC 8628 cihaz akışı başlatma
 *   GET  /device, POST /device               kullanıcının kodu ve şifresini girip cihazı onayladığı ya da
 *                                            reddettiği sayfa (iki adım, CSRF çerezi, hatalı giriş sınırı)
 *   POST /oauth/token                        device_code, refresh_token ve client_credentials (crm-sync) grant'leri
 *   POST /dev/token                          {"sub","roller"} → CRM ekranı token'ı (yalnızca geliştirme)
 *   /panel/...                               deneme paneli (DEV_CRM_API_URL varsa; panel.ts, tools/deneme-panel)
 *
 * mTLS vekili (https://localhost:8443 → http://localhost:8080):
 *   İstemci sertifikasını cihaz CA'sına göre doğrular (verify_if_given) ve sunucuya
 *   X-Client-Cert başlığıyla base64 DER olarak iletir; Caddyfile'daki davranışın aynısı.
 *
 * Anahtarlar, yenileme token'ları ve sertifikalar DEV_DIR'de (varsayılan .dev/, git'e girmez) tutulur.
 */
import "reflect-metadata";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import type { TLSSocket } from "node:tls";
import { fileURLToPath } from "node:url";
import * as x509 from "@peculiar/x509";
import type { SyncPeopleResponse } from "@gtts/api";
import { Companies, CompanyError, companyClaim, splitAccountId, type Account } from "./companies.js";
import { pushToTimeService, type CrmData } from "./data.js";
import { ekypKodFormu, girisFormu, onayFormu, sayfa, sonucSayfasi } from "./device-page.js";
import { EkypSso, SSO_MESSAGES, ekypSsoConfigFromEnv } from "./ekyp-sso.js";
import { SYNC_CLIENT, issuer, signingKey } from "./keys.js";
import { beklemeMetni, girisSiniri, istemciIp } from "./limits.js";
import { panelHandler, type GirisSonucu, type Person } from "./panel.js";
import { Passwords } from "./passwords.js";
import { Yenilemeler } from "./yenileme.js";

x509.cryptoProvider.set(globalThis.crypto);

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const DEV_DIR = process.env.DEV_DIR ?? path.join(ROOT, ".dev");
const CRM_PORT = Number(process.env.DEV_CRM_PORT ?? 9000);
const CRM_HOST = process.env.DEV_CRM_HOST ?? "127.0.0.1";
const PROXY_PORT = Number(process.env.DEV_PROXY_PORT ?? 8443);
const PROXY_ENABLED = process.env.DEV_CRM_PROXY !== "0";
const DEV_TOKEN_ENABLED = process.env.DEV_CRM_DEV_TOKEN !== "0";
const UPSTREAM = new URL(process.env.DEV_UPSTREAM ?? "http://localhost:8080");
const ISSUER = (process.env.DEV_CRM_ISSUER ?? `http://localhost:${CRM_PORT}`).replace(/\/$/, "");
const AGENT_CLIENT = "gtts-ajan";
/** Deneme sunucusunda (DEV_CRM_DATA_FILE ya da DEV_CRM_DEV_TOKEN=0) ortak şifre geçmez; yerel geliştirmede geçer. */
const SHARED_PASSWORD_ENABLED = !process.env.DEV_CRM_DATA_FILE && process.env.DEV_CRM_DEV_TOKEN !== "0";
/**
 * Geçiş kipi (deneme sunucusu, DENEME_ORTAK_SIFRE_GECIS=1): herkes kendi şifresini belirleyene kadar kişiye
 * özel şifresi olmayan hesap ortak şifreyle girebilir (2026-12-05 öncesi davranış). Varsayılan kapalı.
 */
const ORTAK_SIFRE_GECIS = process.env.DENEME_ORTAK_SIFRE_GECIS === "1";
/** Yerel geliştirmenin ortak şifresi (isteğe bağlı; dosya okunamazsa boş, verilmezse "gtts"). */
const PASSWORD = ((): string => {
  if (process.env.DEV_CRM_PASSWORD_FILE) {
    try {
      return readFileSync(process.env.DEV_CRM_PASSWORD_FILE, "utf8").trim();
    } catch {
      return "";
    }
  }
  return process.env.DEV_CRM_PASSWORD ?? "gtts";
})();
/** Deneme sunucusunda (DEV_CRM_DATA_FILE) dışarıdan servis token'ı alınamaz; aktarımı kendisi yapar. */
const SYNC_SECRET: string | null = process.env.DEV_CRM_SYNC_SECRET_FILE
  ? readFileSync(process.env.DEV_CRM_SYNC_SECRET_FILE, "utf8").trim()
  : (process.env.DEV_CRM_SYNC_SECRET ?? (process.env.DEV_CRM_DATA_FILE ? null : "gelistirme"));
/** Zaman Servisi (ör. http://server:8080/api/v1): açılışta aktarım ve deneme paneli için. */
const API_URL = process.env.DEV_CRM_API_URL?.replace(/\/$/, "");
const DATA: CrmData | null = process.env.DEV_CRM_DATA_FILE
  ? (JSON.parse(readFileSync(process.env.DEV_CRM_DATA_FILE, "utf8")) as CrmData)
  : null;
/** e-posta → personel numarası ve roller */
const USERS = new Map<string, { sub: string; roller: string[] }>(
  DATA
    ? DATA.personel.filter((p) => p.aktif).map((p) => [p.eposta.toLowerCase(), { sub: p.crm_personel_id, roller: p.roller ?? [] }])
    : (process.env.DEV_CRM_USERS ?? "ali@sirket.test=CRM-1,ayse@sirket.test=CRM-2")
        .split(",")
        .map((p) => p.split("=").map((s) => s.trim()))
        .map(([email, sub]) => [email!, { sub: sub!, roller: [] }]),
);
/** personel numarası → ad (deneme paneli) */
const NAMES = new Map<string, string>((DATA?.personel ?? []).map((p) => [p.crm_personel_id, p.ad_soyad]));
/** Dosyadaki token rolleri (IK, MUHASEBE, SISTEM_YONETICISI); SyncHUB'da işe alınanlarda yok. */
const FILE_ROLES = new Map<string, string[]>((DATA?.personel ?? []).map((p) => [p.crm_personel_id, p.roller ?? []]));

/** Sign-in with the EKYP account (ekyp-sso.ts); null = email + password kept here. */
const EKYP_SSO = ekypSsoConfigFromEnv(process.env, ISSUER);
if (EKYP_SSO && !process.env.DEV_CRM_API_URL) throw new Error("EKYP sign-in needs the panel (DEV_CRM_API_URL)");
const SSO = EKYP_SSO ? new EkypSso(EKYP_SSO) : null;

/**
 * SYNCHUB_ACIK_KAYIT=1: anyone EKYP lets in may create a company or use SyncHUB alone. Off until SyncHUB opens to
 * everybody: then only employees and invited people get in.
 */
const OPEN_SIGN_UP = process.env.SYNCHUB_ACIK_KAYIT === "1";
/**
 * SYNCHUB_YONETIM_HESAPLARI=P-0001,…: management accounts (account ids, companies.ts). They open only from the EKYP
 * admin panel and no computer can be connected to them.
 */
const MANAGEMENT = new Set((process.env.SYNCHUB_YONETIM_HESAPLARI ?? "").split(",").map((s) => s.trim()).filter(Boolean));

const file = (name: string) => path.join(DEV_DIR, name);
const rand = (n = 32) => randomBytes(n).toString("base64url");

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
  /** Kodu isteyen bilgisayarın bildirdiği ad ve platform (ajan gönderirse; onay adımında gösterilir). */
  cihazAdi?: string;
  platform?: string;
  /** Account id (companies.ts) the computer is approved for. */
  sub?: string;
  denied?: boolean;
}
const grants = new Map<string, DeviceGrant>(); // device_code → grant
/** Onay adımı: giriş doğrulandıktan sonraki Onayla/Reddet formu (5 dk, tek kullanımlık, CSRF çerezine bağlı). */
interface DeviceApproval {
  deviceCode: string;
  /** The person's accounts to choose from (one per company); the first is preselected. */
  hesaplar: Pick<Account, "id" | "adSoyad" | "sirketAdi" | "tur">[];
  eposta: string;
  csrf: string;
  expires: number;
}
const approvals = new Map<string, DeviceApproval>();
const CSRF_COOKIE = "gtts_cihaz";

/** Ajanın gönderdiği serbest metin: denetim karakterleri atılır, kısaltılır. */
const temizMetin = (v: string | null, n: number) => v?.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, n) || undefined;

/** İki metni sabit zamanda karşılaştırır. */
function ayni(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}
const yenilemeler = new Yenilemeler(() => rand());
const refreshTokens = yenilemeler.etkin; // refresh_token → sub

/** Yenileme token'ları diskte tutulur: yeniden başlatmada ajanların yeniden kayıt olması gerekmesin. */
async function loadRefreshTokens() {
  const p = file("refresh-tokens.json");
  if (!existsSync(p)) return;
  for (const [t, sub] of Object.entries(JSON.parse(await readFile(p, "utf8")) as Record<string, string>)) refreshTokens.set(t, sub);
}
let saving = Promise.resolve();
function saveRefreshTokens() {
  const body = JSON.stringify(Object.fromEntries(refreshTokens));
  saving = saving.then(() => writeFile(file("refresh-tokens.json"), body, { mode: 0o600 })).catch((e) => console.error(e));
}

function userCode() {
  const alphabet = "BCDFGHJKLMNPQRSTVWXZ";
  const pick = () => alphabet[randomBytes(1)[0]! % alphabet.length];
  return `${Array.from({ length: 4 }, pick).join("")}-${Array.from({ length: 4 }, pick).join("")}`;
}

async function readBody(req: http.IncomingMessage, limit = 65_536): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > limit) throw new Error("gövde çok büyük");
    chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function json(res: http.ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(body));
}

/** Uygulama simgesi (assets/, logo değişince assets/simgeler.sh): sekme simgesi ve panel yoksa logo. */
const readAsset = (name: string) => {
  try {
    return readFileSync(path.join(ROOT, "assets", name), "utf8");
  } catch {
    return "";
  }
};
const SIMGE = readAsset("simge.svg");
const SIMGE_URI = SIMGE ? `data:image/svg+xml;base64,${Buffer.from(SIMGE).toString("base64")}` : "";
const FAVICON = SIMGE_URI ? `<link rel="icon" href="${SIMGE_URI}">` : "";
const PANEL_DIR = process.env.DEV_CRM_PANEL_DIR ?? path.join(ROOT, "tools/deneme-panel/dist");
/** Cihaz sayfasındaki logo: panelin giriş ekranındakiyle aynı (derlenmiş panelde, oturumsuz sunulur); yoksa simge. */
const LOGO = ((): string => {
  if (!process.env.DEV_CRM_API_URL) return SIMGE_URI;
  try {
    const ad = readdirSync(path.join(PANEL_DIR, "assets")).find((f) => /^logo-[\w-]+\.jpg$/.test(f));
    return ad ? `panel/assets/${ad}` : SIMGE_URI;
  } catch {
    return SIMGE_URI;
  }
})();
const SAYFA = { logo: LOGO, favicon: FAVICON };

const passwords = new Passwords(file("sifreler.json"));

/**
 * Kişiye özel şifreyle giriş. Şifresi olmayan hesap giremez ("sifresiz": yöneticisinden ya da İK'dan
 * geçici şifre ister); ortak şifre yalnızca yerel geliştirmede ve geçiş kipinde, yalnızca şifresi olmayan
 * hesapta geçer (kişiye özel şifresi olan hiçbir zaman ortak şifreyle giremez).
 */
async function checkPassword(sub: string, given: string | null | undefined): Promise<GirisSonucu> {
  const own = await passwords.check(sub, given ?? "");
  if (own !== null) return own ? "tamam" : "yanlis";
  if ((SHARED_PASSWORD_ENABLED || ORTAK_SIFRE_GECIS) && PASSWORD) return ayni(given ?? "", PASSWORD) ? "tamam" : "yanlis";
  return "sifresiz";
}

/** Geçiş kipinde: kaç etkin hesabın kişiye özel şifresi yok (yalnızca sayı; ad ya da e-posta yazılmaz). */
function sifresizUyarisi(kaynak: string) {
  if (!ORTAK_SIFRE_GECIS) return;
  const subs = new Set([...USERS.values()].map((u) => u.sub));
  const sifresiz = [...subs].filter((s) => !passwords.has(s)).length;
  console.warn(
    `UYARI: ortak şifre geçiş kipi açık (DENEME_ORTAK_SIFRE_GECIS=1): ${subs.size} etkin hesaptan ${sifresiz} tanesinin ` +
      `kişiye özel şifresi yok ve ortak şifreyle girebiliyor (${kaynak}). Herkes kendi şifresini belirleyince kipi kapatın.`,
  );
}

const SIFRESIZ = "Şifren tanımlı değil; yöneticinden ya da İK'dan geçici şifre iste.";
const siniri = girisSiniri();

/**
 * EKYP sign-in finished for a device code (panel.ts, /panel/sso/donus): the verified email must be an
 * active employee; then the approval step opens on the device page, bound to a fresh CSRF cookie.
 */
function ekypDeviceSignIn(companies: Companies) {
  const cookiePath = new URL(`${ISSUER}/device`).pathname;
  const secure = ISSUER.startsWith("https://") ? "; Secure" : "";
  return async (_req: http.IncomingMessage, res: http.ServerResponse, deviceCode: string, person: Person): Promise<void> => {
    const grant = grants.get(deviceCode);
    if (!grant || grant.expires < Date.now() || grant.sub || grant.denied) {
      return sayfa(res, SAYFA, sonucSayfasi.hata("Kodun süresi dolmuş ya da kod kullanılmış. SyncHUB kurulumunda yeni kod al.", `${ISSUER}/device`), {}, 400);
    }
    let hesaplar: Account[];
    let davetler: unknown[];
    try {
      ({ accounts: hesaplar, invites: davetler } = await companies.enter(person.email, person.name, "device"));
    } catch (err) {
      const metin = err instanceof CompanyError ? err.message : SSO_MESSAGES.failed;
      return sayfa(res, SAYFA, sonucSayfasi.hata(metin, `${ISSUER}/device`), {}, err instanceof CompanyError ? err.status : 502);
    }
    if (!hesaplar.length) {
      console.log("device sign-in refused: no company for this EKYP email");
      return sayfa(res, SAYFA, sonucSayfasi.hata(davetler.length ? SSO_MESSAGES.inviteWaiting : SSO_MESSAGES.notEmployee, `${ISSUER}/device`), {}, 403);
    }
    const onay = rand(24);
    const csrf = rand(24);
    approvals.set(onay, { deviceCode, hesaplar, eposta: person.email, csrf, expires: Date.now() + 300_000 });
    const cookies = [res.getHeader("set-cookie"), `${CSRF_COOKIE}=${csrf}; Path=${cookiePath}; HttpOnly; SameSite=Lax; Max-Age=1800${secure}`]
      .flat()
      .filter((c): c is string => typeof c === "string");
    res.setHeader("set-cookie", cookies);
    res.writeHead(303, { location: `${ISSUER}/device?onay=${onay}`, "cache-control": "no-store" }).end();
  };
}

// ───────────── Cihaz onayı sayfası ─────────────

type FindUser = (email: string | null | undefined) => Promise<{ sub: string; roller: string[] } | undefined>;

/** "bcdf ghjk", "BCDFGHJK" → "BCDF-GHJK" (ajanın gösterdiği biçim). */
const kodBicimi = (v: string) => {
  const h = v.toUpperCase().replace(/[^A-Z]/g, "");
  return h.length === 8 ? `${h.slice(0, 4)}-${h.slice(4)}` : v.trim().toUpperCase().slice(0, 16);
};

/**
 * İki adım: (1) kod, e-posta ve şifre; (2) kodu isteyen bilgisayarın adıyla Onayla / Reddet. Formlar
 * çerezle eşleşen CSRF değeri taşır (SameSite=Strict: başka siteden gönderilen form geçmez). Hatalı
 * girişler panel girişiyle aynı sınıra sayılır; reddedilen kodda ajan access_denied alır.
 */
function deviceHandler(findUser: FindUser) {
  const cookiePath = new URL(`${ISSUER}/device`).pathname;
  const secure = ISSUER.startsWith("https://") ? "; Secure" : "";
  const csrfOf = (req: http.IncomingMessage) =>
    new RegExp(`(?:^|;\\s*)${CSRF_COOKIE}=([A-Za-z0-9_-]{20,64})(?:;|$)`).exec(req.headers.cookie ?? "")?.[1];
  const yeniden = (kod?: string | null) => `device${kod ? `?user_code=${encodeURIComponent(kodBicimi(kod))}` : ""}`;
  const gelistirme = () => (DATA ? undefined : `Geliştirme CRM'i. Kullanıcılar: ${[...USERS.keys()].join(", ")}`);

  const csrfCookie = (csrf: string) => `${CSRF_COOKIE}=${csrf}; Path=${cookiePath}; HttpOnly; SameSite=Strict; Max-Age=1800${secure}`;
  // The code form redirects to EKYP's authorization screen, which lives in the EKYP web app.
  const ssoSayfa = SSO ? { ...SAYFA, formAction: SSO.cfg.webOrigin } : SAYFA;

  return async (req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<void> => {
    // EKYP sign-in, back from EKYP (ekypDeviceSignIn): the approval step, bound to this browser's CSRF cookie.
    if (SSO && req.method === "GET" && url.searchParams.has("onay")) {
      const a = approvals.get(url.searchParams.get("onay") ?? "");
      const csrf = csrfOf(req);
      if (!a || a.expires < Date.now() || !csrf || !ayni(a.csrf, csrf)) {
        return sayfa(res, SAYFA, sonucSayfasi.hata("Onay adımının süresi doldu. Kodu yeniden gir.", yeniden()), {}, 400);
      }
      const g = grants.get(a.deviceCode);
      return sayfa(
        res,
        SAYFA,
        onayFormu({ csrf, onay: url.searchParams.get("onay")!, hesaplar: a.hesaplar, eposta: a.eposta, ...(g?.cihazAdi ? { cihazAdi: g.cihazAdi } : {}), ...(g?.platform ? { platform: g.platform } : {}) }),
      );
    }
    if (SSO && req.method === "GET") {
      const csrf = csrfOf(req) ?? rand(24);
      return sayfa(res, ssoSayfa, ekypKodFormu({ csrf, kod: kodBicimi(url.searchParams.get("user_code") ?? "") }), { "set-cookie": csrfCookie(csrf) });
    }
    if (req.method === "GET") {
      const csrf = csrfOf(req) ?? rand(24);
      return sayfa(res, SAYFA, girisFormu({ csrf, kod: kodBicimi(url.searchParams.get("user_code") ?? ""), gelistirme: gelistirme() }), {
        "set-cookie": `${CSRF_COOKIE}=${csrf}; Path=${cookiePath}; HttpOnly; SameSite=Strict; Max-Age=1800${secure}`,
      });
    }
    if (req.method !== "POST") return void res.writeHead(405, { allow: "GET, POST" }).end();
    const form = new URLSearchParams(await readBody(req, 8192));
    const csrf = csrfOf(req);
    if (!csrf || !ayni(form.get("csrf") ?? "", csrf)) {
      const metin = "Sayfanın süresi doldu ya da form başka bir siteden gönderildi. Baştan başla.";
      return sayfa(res, SAYFA, sonucSayfasi.hata(metin, yeniden(form.get("user_code"))), {}, 403);
    }
    const ip = istemciIp(req);

    if (form.get("adim") === "karar") {
      const anahtar = form.get("onay") ?? "";
      const a = approvals.get(anahtar);
      approvals.delete(anahtar);
      if (!a || a.expires < Date.now() || !ayni(a.csrf, csrf)) {
        return sayfa(res, SAYFA, sonucSayfasi.hata("Onay adımının süresi doldu. Kodu yeniden gir.", yeniden()), {}, 400);
      }
      const grant = grants.get(a.deviceCode);
      if (!grant || grant.expires < Date.now() || grant.sub || grant.denied) {
        return sayfa(res, SAYFA, sonucSayfasi.hata("Kodun süresi dolmuş ya da kod kullanılmış. SyncHUB kurulumunda yeni kod al.", yeniden()), {}, 400);
      }
      const karar = form.get("karar");
      if (karar === "reddet") {
        grant.denied = true;
        console.log(`cihaz kaydı reddedildi: ${a.hesaplar[0]!.id}${grant.cihazAdi ? ` (${grant.cihazAdi})` : ""}`);
        return sayfa(res, SAYFA, sonucSayfasi.reddedildi());
      }
      if (karar !== "onayla") return sayfa(res, SAYFA, sonucSayfasi.hata("Onayla ya da Reddet'i seç.", yeniden()), {}, 400);
      const hesap = a.hesaplar.length === 1 ? a.hesaplar[0]! : a.hesaplar.find((h) => h.id === form.get("hesap"));
      if (!hesap) return sayfa(res, SAYFA, sonucSayfasi.hata("Bilgisayarın hangi şirkete kaydedileceğini seç.", yeniden()), {}, 400);
      grant.sub = hesap.id;
      console.log(`cihaz onaylandı: ${hesap.id}${grant.cihazAdi ? ` (${grant.cihazAdi})` : ""}`);
      return sayfa(res, SAYFA, sonucSayfasi.onaylandi(hesap.adSoyad, hesap.sirketAdi));
    }

    const kod = kodBicimi(form.get("user_code") ?? "");
    if (SSO) {
      // Code first (limited per IP like wrong logins), then EKYP decides who is approving.
      const tekrarKod = (uyari: string, durum: number, ek: Record<string, string> = {}) =>
        sayfa(res, ssoSayfa, ekypKodFormu({ csrf, kod, uyari }), ek, durum);
      const bekle = siniri.bekle("", ip);
      if (bekle > 0) return tekrarKod(beklemeMetni(bekle), 429, { "retry-after": String(bekle) });
      const kayit = [...grants.entries()].find(([, g]) => g.userCode === kod);
      if (!kayit || kayit[1].expires < Date.now() || kayit[1].sub || kayit[1].denied) {
        siniri.hata(null, ip);
        return tekrarKod("Kod geçersiz ya da süresi dolmuş. SyncHUB kurulumunun gösterdiği kodu gir; süresi dolduysa kurulumda yeni kod al.", 400);
      }
      try {
        const { location, cookie } = await SSO.begin({ kind: "device", deviceCode: kayit[0] });
        return void res.writeHead(303, { location, "set-cookie": cookie, "cache-control": "no-store" }).end();
      } catch {
        return tekrarKod(SSO_MESSAGES.unreachable, 502);
      }
    }
    const eposta = (form.get("email") ?? "").trim().slice(0, 254);
    const tekrar = (uyari: string, durum: number, ek: Record<string, string> = {}) =>
      sayfa(res, SAYFA, girisFormu({ csrf, kod, eposta, uyari, gelistirme: gelistirme() }), ek, durum);
    const user = await findUser(eposta);
    const hesap = user?.sub ?? `e:${eposta.toLowerCase()}`;
    const bekle = siniri.bekle(hesap, ip);
    if (bekle > 0) return tekrar(beklemeMetni(bekle), 429, { "retry-after": String(bekle) });
    const kayit = [...grants.entries()].find(([, g]) => g.userCode === kod);
    if (!kayit || kayit[1].expires < Date.now() || kayit[1].sub || kayit[1].denied) {
      siniri.hata(null, ip);
      return tekrar("Kod geçersiz ya da süresi dolmuş. SyncHUB kurulumunun gösterdiği kodu gir; süresi dolduysa kurulumda yeni kod al.", 400);
    }
    // Bilinmeyen e-postada da şifre denetimi kadar beklenir (hesabın varlığı süreden anlaşılmasın).
    const sonuc: GirisSonucu = user ? await checkPassword(user.sub, form.get("password")) : (await passwords.check("", ""), "yanlis");
    if (!user || sonuc !== "tamam") {
      siniri.hata(hesap, ip);
      await new Promise((r) => setTimeout(r, 1000));
      return tekrar(sonuc === "sifresiz" ? SIFRESIZ : "E-posta ya da şifre hatalı.", 401);
    }
    siniri.basari(hesap);
    const onay = rand(24);
    const hesaplar = [{ id: user.sub, adSoyad: NAMES.get(user.sub) ?? user.sub, sirketAdi: "", tur: "SIRKET" as const }];
    approvals.set(onay, { deviceCode: kayit[0], hesaplar, eposta, csrf, expires: Date.now() + 300_000 });
    const g = kayit[1];
    return sayfa(
      res,
      SAYFA,
      onayFormu({ csrf, onay, hesaplar, eposta, ...(g.cihazAdi ? { cihazAdi: g.cihazAdi } : {}), ...(g.platform ? { platform: g.platform } : {}) }),
    );
  };
}

async function main() {
  await mkdir(DEV_DIR, { recursive: true });
  const signer = await signingKey(DEV_DIR);
  await loadRefreshTokens();
  await passwords.load();

  const issue = issuer(signer, ISSUER);

  const tokenResponse = async (account: string, refresh = yenilemeler.ver(account)) => {
    saveRefreshTokens();
    const { sub, sirket } = splitAccountId(account);
    return {
      access_token: await issue(sub, { azp: AGENT_CLIENT, ...companyClaim(sirket) }, "1h"),
      token_type: "Bearer",
      expires_in: 3600,
      refresh_token: refresh,
    };
  };

  // Deneme kipinde personel SyncHUB'da yönetilir (2026-12-04 kararı): dosya yalnızca ilk kurulumda bir kez
  // aktarılır; giriş için kişi listesi SyncHUB'dan (GET /sync/people) 30 sn'de bir ve bilinmeyen e-postada yenilenir.
  const serviceToken = () => issue(SYNC_CLIENT, { azp: SYNC_CLIENT }, "10m");
  let lastRefresh = 0;
  let peopleLoaded = false;
  const refreshUsers = async () => {
    if (!API_URL || !DATA) return;
    lastRefresh = Date.now();
    const res = await fetch(`${API_URL}/sync/people`, { headers: { authorization: `Bearer ${await serviceToken()}` } });
    if (!res.ok) throw new Error(`GET /sync/people → ${res.status}`);
    const { kisiler } = (await res.json()) as SyncPeopleResponse;
    USERS.clear();
    for (const k of kisiler) {
      if (k.ad_soyad) NAMES.set(k.crm_personel_id, k.ad_soyad);
      if (k.aktif && k.eposta) USERS.set(k.eposta.toLowerCase(), { sub: k.crm_personel_id, roller: FILE_ROLES.get(k.crm_personel_id) ?? [] });
    }
    peopleLoaded = true;
  };
  const findUser = async (email: string | null | undefined) => {
    const key = email?.trim().toLowerCase() ?? "";
    if (!USERS.has(key) && API_URL && DATA && Date.now() - lastRefresh > 5_000) await refreshUsers().catch(() => {});
    return USERS.get(key);
  };

  const companies = API_URL ? new Companies(API_URL, serviceToken, (sub) => FILE_ROLES.get(sub) ?? [], fetch, { openSignUp: OPEN_SIGN_UP, management: MANAGEMENT }) : null;
  const panel = API_URL
    ? panelHandler({
        issuer: ISSUER,
        apiUrl: API_URL,
        staticDir: PANEL_DIR,
        findUser,
        names: NAMES,
        fileRoles: FILE_ROLES,
        checkPassword,
        ortakSifreGecisi: ORTAK_SIFRE_GECIS,
        passwords,
        limit: siniri,
        issue: (sub, claims) => issue(sub, claims, "10m"),
        sso: SSO && companies ? { client: SSO, page: SAYFA, onDeviceSignIn: ekypDeviceSignIn(companies), companies, openSignUp: OPEN_SIGN_UP } : null,
      })
    : null;
  // Süresi dolan cihaz kodları ve onay adımları bellekte birikmesin.
  setInterval(() => {
    const now = Date.now();
    for (const [k, g] of grants) if (g.expires < now) grants.delete(k);
    for (const [k, a] of approvals) if (a.expires < now) approvals.delete(k);
  }, 60_000).unref();

  const devicePage = deviceHandler(findUser);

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
        grants.set(deviceCode, {
          userCode: code,
          expires: Date.now() + 600_000,
          cihazAdi: temizMetin(form.get("cihaz_adi"), 64),
          platform: temizMetin(form.get("platform"), 16),
        });
        return json(res, 200, {
          device_code: deviceCode,
          user_code: code,
          verification_uri: `${ISSUER}/device`,
          verification_uri_complete: `${ISSUER}/device?user_code=${code}`,
          expires_in: 600,
          interval: 5,
        });
      }

      if (url.pathname === "/device") return await devicePage(req, res, url);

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
          // Right after a start the list of people is still empty: nobody has left, the agent asks again later.
          if (API_URL && DATA && !peopleLoaded) return json(res, 503, { error: "temporarily_unavailable" });
          const yeni = yenilemeler.dondur(form.get("refresh_token") ?? "");
          if (!yeni) return json(res, 400, { error: "invalid_grant" });
          // The list of people is the first company's. Elsewhere the Time Service itself turns away a person who left.
          if (!yeni.sub.includes(":") && ![...USERS.values()].some((u) => u.sub === yeni.sub)) {
            yenilemeler.iptal(yeni.yeni);
            saveRefreshTokens();
            return json(res, 400, { error: "invalid_grant" }); // çalışan ayrıldı
          }
          return json(res, 200, await tokenResponse(yeni.sub, yeni.yeni));
        }
        if (grantType === "client_credentials") {
          if (SYNC_SECRET === null || form.get("client_id") !== SYNC_CLIENT || form.get("client_secret") !== SYNC_SECRET) {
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

      if (DEV_TOKEN_ENABLED && req.method === "POST" && url.pathname === "/dev/token") {
        const body = JSON.parse((await readBody(req)) || "{}") as { sub?: string; roller?: string[] };
        if (!body.sub) return json(res, 400, { error: "sub gerekli" });
        return json(res, 200, { access_token: await issue(body.sub, { roller: body.roller ?? [] }, "10m") });
      }
      if (panel && (url.pathname === "/panel" || url.pathname.startsWith("/panel/"))) return await panel(req, res, url);
      json(res, 404, { error: "not_found" });
    } catch (err) {
      console.error(err);
      json(res, 500, { error: "server_error", hata: "Sunucuda beklenmeyen bir hata oldu; biraz sonra yeniden dene." });
    }
  });

  // İlk aktarımdan sonra personel SyncHUB'da yönetilir: organizasyon dosyasındaki eski liste (silinen ya da
  // e-postası değişen kişiler) SyncHUB'dan ilk liste gelene kadar bile giriş yapamasın.
  if (API_URL && DATA && existsSync(file("ilk-aktarim-tamam"))) USERS.clear();
  crm.listen(CRM_PORT, CRM_HOST);
  if (SSO) console.log(`EKYP sign-in: ${SSO.cfg.issuer} (client ${SSO.cfg.clientId}, framed by ${SSO.cfg.webOrigin}); passwords are not used`);
  console.log(
    `sahte CRM:  ${ISSUER}  (${USERS.size} kullanıcı${SHARED_PASSWORD_ENABLED ? `: ${[...USERS.keys()].join(", ")}, ortak şifre: ${PASSWORD}` : ""})`,
  );
  if (ORTAK_SIFRE_GECIS && !PASSWORD) console.warn("UYARI: DENEME_ORTAK_SIFRE_GECIS=1 ama ortak şifre (DEV_CRM_PASSWORD_FILE) okunamadı; geçiş kipi etkisiz");
  // Kişi listesi SyncHUB'dan gelecekse sayı ilk listeden sonra yazılır (dosyadaki eski liste yanıltmasın).
  if (!(API_URL && DATA && USERS.size === 0)) sifresizUyarisi("açılış");

  if (API_URL && DATA) {
    const data = DATA;
    const marker = file("ilk-aktarim-tamam");
    void (async () => {
      if (!existsSync(marker)) {
        const admin = data.personel.find((p) => p.aktif && p.roller?.includes("SISTEM_YONETICISI"));
        const adminToken = admin ? () => issue(admin.crm_personel_id, { roller: admin.roller }, "10m") : null;
        await pushToTimeService(API_URL, data, serviceToken, adminToken);
        await writeFile(marker, new Date().toISOString());
      } else {
        console.log("ilk aktarım daha önce yapıldı; personel SyncHUB'da yönetiliyor");
      }
      let ilkListe = true;
      for (;;) {
        try {
          await refreshUsers();
          if (ilkListe) sifresizUyarisi("SyncHUB kişi listesi");
          ilkListe = false;
        } catch (err) {
          console.error("kişi listesi alınamadı:", err instanceof Error ? err.message : err);
        }
        // İlk liste gelene kadar kimse giremez (liste yukarıda boşaltıldı): kurulumda Zaman Servisi birkaç
        // saniye sonra açılır, bu yüzden ilk liste 3 sn arayla denenir; sonra 30 sn'de bir yenilenir.
        await new Promise((r) => setTimeout(r, ilkListe ? 3_000 : 30_000));
      }
    })();
  }

  if (!PROXY_ENABLED) return;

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

  proxy.listen(PROXY_PORT, "127.0.0.1");
  console.log(`mTLS vekili: https://localhost:${PROXY_PORT} → ${UPSTREAM.origin}  (ajan için TLS CA: ${file("tls-ca.pem")})`);
}

await main();
