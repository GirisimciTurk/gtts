/**
 * Deneme paneli (tools/deneme-panel, React): gerçek CRM ekranları gelene kadar ürünü tarayıcıdan
 * kullanmak için. Oturumdaki kişi adına kısa ömürlü CRM token'ı üretip istekleri Zaman Servisine
 * iletir; yetkiyi Zaman Servisi uygular (çalışan kendi gününü, yönetici ekibini görür; yönetim
 * işlemleri /manage yetkilerine bağlı). Token tarayıcıya verilmez; oturum HttpOnly, SameSite=Strict
 * çerezle tutulur. Giriş, çıkış ve yazma istekleri (POST/PATCH/PUT/DELETE) ayrıca `x-gtts-panel: 1`
 * başlığı ve JSON gövde ister (başka sitenin form gönderimiyle tetiklenemez). Hatalı girişler hesap ve
 * IP başına sınırlanır (limits.ts).
 *
 *   GET  /panel/                 derlenmiş uygulama (DEV_CRM_PANEL_DIR, varsayılan tools/deneme-panel/dist)
 *   POST /panel/giris            {"email","password"} → çerez
 *   POST /panel/cikis
 *   GET  /panel/ben              oturumdaki kişi, roller, organizasyondaki adlar, şifre geçici mi
 *   POST /panel/sifre            {"mevcut","yeni"} → kişi kendi şifresini belirler
 *   POST /panel/personel-sifre   {"employee_id","sifre"} → yönetici geçici şifre verir: yetkiyi Zaman Servisi
 *                                denetler, denetim kaydına yazar ve kişiye bildirir
 *                                (POST /manage/employees/{id}/password-reset); şifre yalnızca 200'de kaydedilir
 *   POST /panel/sirket/sec|kur|davet   EKYP sign-in: switch company, create one (or the personal space), answer an invitation
 *   *    /panel/api/<yol>        Zaman Servisine /api/v1/<yol> (GET, POST, PATCH, PUT, DELETE)
 *
 * İşe alma (POST /panel/api/manage/employees) gövdesindeki `sifre` ve toplu aktarmadaki (POST
 * /panel/api/manage/employees/import) kişi başına `sifre` Zaman Servisine iletilmez: işe alma başarılı
 * olursa (yetkiyi Zaman Servisi denetler) yeni kişilerin geçici şifresi olarak burada saklanır.
 *
 * Zaman Servisi kişinin artık etkin çalışan olmadığını söylerse (403) oturum kapanır; panel giriş
 * ekranına döner. İstekler kişinin IP'siyle (X-Forwarded-For) iletilir: Hesabım'daki oturum bilgisi.
 */
import { PROCESSING_AGREEMENT_VERSION, type TeamChange } from "@gtts/api";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import type http from "node:http";
import path from "node:path";
import { sayfa, sonucSayfasi, type SayfaOptions } from "./device-page.js";
import { CompanyError, HOME_COMPANY, companyClaim, type Account, type Companies } from "./companies.js";
import { SSO_MESSAGES, SsoError, type EkypSso, type SsoSource } from "./ekyp-sso.js";
import { beklemeMetni, istemciIp, type GirisSiniri } from "./limits.js";
import { passwordProblem, type Passwords } from "./passwords.js";

/** Şifre denetimi: "sifresiz" kişiye özel şifresi olmayan hesap (giremez). */
export type GirisSonucu = "tamam" | "yanlis" | "sifresiz";

interface PanelOptions {
  issuer: string;
  apiUrl: string;
  /** Derlenmiş panel klasörü (index.html, assets/). */
  staticDir: string;
  findUser: (email: string | null | undefined) => Promise<{ sub: string; roller: string[] } | undefined>;
  names: Map<string, string>;
  /** Organizasyon dosyasındaki token rolleri (şifre sıfırlamada hedefin yetkileri bunlarla hesaplanır). */
  fileRoles: Map<string, string[]>;
  checkPassword: (sub: string, given: string | null | undefined) => Promise<GirisSonucu>;
  /** Geçiş kipi (DENEME_ORTAK_SIFRE_GECIS=1): şifresi olmayan ortak şifreyle girer; panel kendi şifresini belirlemesini ister. */
  ortakSifreGecisi: boolean;
  passwords: Passwords;
  limit: GirisSiniri;
  issue: (sub: string, claims: { roller: string[]; sirket?: string }) => Promise<string>;
  /**
   * Sign-in with the EKYP account (ekyp-sso.ts). Set = the panel has no password login: /panel/sso/giris
   * starts the EKYP sign-in, password endpoints answer 403 and first passwords given while hiring are
   * dropped (people sign in with the EKYP account of the same email).
   */
  sso?: {
    client: EkypSso;
    /** Page look (logo, favicon) for the sign-in error pages. */
    page: SayfaOptions;
    /** The sign-in was started on the device page: continue there with the verified email. */
    onDeviceSignIn: (req: http.IncomingMessage, res: http.ServerResponse, deviceCode: string, person: Person) => Promise<void>;
    companies: Companies;
    /** People without a company may create one or use SyncHUB alone; off = only invitations and employees get in. */
    openSignUp: boolean;
  } | null;
}

/** Who EKYP says is signing in (verified email). */
export interface Person {
  email: string;
  name: string;
}

interface Session {
  /** The company the session works in; null while the person has none yet (first run). */
  hesap: Pick<Account, "id" | "sub" | "roller"> & Partial<Account> | null;
  /** EKYP sign-in: lets the person switch company, create one or answer an invitation. */
  kisi: Person | null;
  /** Management account that came in from the EKYP admin panel: may open the list of all teams. */
  yonetim: boolean;
  expires: number;
}
type Active = Session & { hesap: NonNullable<Session["hesap"]> };
const active = (s: Session): s is Active => s.hesap !== null;

const SESSION_MS = 12 * 3_600_000;
const COOKIE = "gtts_deneme";
const COMPANY_COOKIE = "gtts_sirket";
/** Remembers that the panel was opened from the EKYP admin panel, for a later silent sign-in (session expired). */
const SOURCE_COOKIE = "gtts_kaynak";
const SIFRESIZ = "Şifren tanımlı değil; yöneticinden ya da İK'dan geçici şifre iste.";
const KAPANDI = "Hesabın artık etkin değil; oturumun kapatıldı.";
/** Zaman Servisinin etkin olmayan kullanıcıya verdiği 403 (Türkçe ve İngilizce). */
const ETKIN_DEGIL = new Set(["Kullanıcı aktif bir çalışan değil", "The user is not an active employee"]);
/** Şifre sıfırlama Zaman Servisinde yalnızca /panel/personel-sifre üzerinden çağrılır (şifre burada kaydedilir). */
const SIFIRLAMA_YOLU = /^\/panel\/api\/manage\/employees\/[^/]+\/password-reset\/?$/;
const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".webmanifest": "application/manifest+json",
};

async function readBody(req: http.IncomingMessage, limit = 16_384): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > limit) throw new Error("gövde çok büyük");
    chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function json(res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", ...headers }).end(JSON.stringify(body));
}

const isJson = (req: http.IncomingMessage) => req.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() === "application/json";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function panelHandler(o: PanelOptions) {
  const base = `${o.issuer}/panel`;
  const basePath = new URL(base).pathname;
  const secure = base.startsWith("https://") ? "; Secure" : "";
  const sessions = new Map<string, Session>();
  const root = path.resolve(o.staticDir);
  if (!existsSync(path.join(root, "index.html"))) {
    console.warn(`deneme paneli derlenmemiş: ${root}/index.html yok (pnpm --filter @gtts/deneme-panel build)`);
  }
  const clearCookie = `${COOKIE}=; Path=${basePath}; HttpOnly; SameSite=Strict; Max-Age=0${secure}`;

  // Süresi dolan oturumlar bellekte birikmesin.
  setInterval(() => {
    const now = Date.now();
    for (const [id, x] of sessions) if (x.expires < now) sessions.delete(id);
  }, 10 * 60_000).unref();

  const cookieId = (req: http.IncomingMessage) => /(?:^|;\s*)gtts_deneme=([A-Za-z0-9_-]+)/.exec(req.headers.cookie ?? "")?.[1];
  const session = (req: http.IncomingMessage): Session | null => {
    const id = cookieId(req);
    const s = id ? sessions.get(id) : undefined;
    if (!s) return null;
    if (s.expires < Date.now()) {
      sessions.delete(id!);
      return null;
    }
    return s;
  };
  /** Şifre değişince kişinin (isteği yapan oturum dışındaki) panel oturumları kapanır. */
  const dropSessions = (sub: string, keep?: string) => {
    for (const [id, x] of sessions) if (x.hesap?.id === sub && id !== keep) sessions.delete(id);
  };
  // Kurtarma komutu (src/sifre.ts) şifre verince kişinin açık oturumları kapanır.
  o.passwords.watch((sub) => dropSessions(sub));

  /** Zaman Servisine kişinin adına istek (token burada üretilir; IP Hesabım'daki oturum bilgisi için iletilir). */
  const upstream = async (s: Active, req: http.IncomingMessage, yol: string, init: { method?: string; body?: string } = {}) =>
    fetch(`${o.apiUrl}/${yol}`, {
      method: init.method ?? "GET",
      headers: {
        authorization: `Bearer ${await o.issue(s.hesap.sub, { roller: s.hesap.roller, ...companyClaim(s.hesap.sirket ?? HOME_COMPANY) })}`,
        "x-forwarded-for": istemciIp(req),
        ...(init.body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(init.body !== undefined ? { body: init.body } : {}),
    });

  /** Yanıt "etkin çalışan değil" ise kişinin bütün oturumları kapanır ve true döner. */
  const etkinDegil = (s: Active, status: number, govde: Buffer): boolean => {
    if (status !== 403) return false;
    try {
      const hata = (JSON.parse(govde.toString("utf8")) as { hata?: unknown }).hata;
      if (typeof hata !== "string" || !ETKIN_DEGIL.has(hata)) return false;
    } catch {
      return false;
    }
    dropSessions(s.hesap.id);
    console.log(`oturum kapatıldı: ${s.hesap.id} artık etkin çalışan değil`);
    return true;
  };

  const serveStatic = async (res: http.ServerResponse, rel: string) => {
    const file = path.resolve(root, rel);
    if (!file.startsWith(root + path.sep) || !existsSync(file)) return void res.writeHead(404).end();
    let icerik = await readFile(file);
    // The app learns the sign-in method before any session exists (its login screen differs).
    if (rel === "index.html" && sso) icerik = Buffer.from(icerik.toString("utf8").replace("<head>", '<head><meta name="gtts-giris" content="ekyp">'));
    res.writeHead(200, {
      "content-type": TYPES[path.extname(file)] ?? "application/octet-stream",
      "cache-control": rel.startsWith("assets/") ? "public, max-age=31536000, immutable" : "no-cache",
      "x-content-type-options": "nosniff",
      ...(rel === "index.html"
        ? { "content-security-policy": `default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; frame-ancestors ${frameAncestors}` }
        : {}),
    });
    res.end(icerik);
  };

  const sso = o.sso ?? null;
  const adminOrigin = sso?.client.cfg.adminOrigin ?? null;
  /** Framing: only the EKYP web app and admin panel may embed the panel (EKYP sign-in); otherwise nobody. */
  const frameAncestors = sso ? ["'self'", sso.client.cfg.webOrigin, ...(adminOrigin ? [adminOrigin] : [])].join(" ") : "'none'";
  /**
   * EKYP opens the panel with an explicit entry (`?kaynak=admin`, or nothing for the web app). The panel's own
   * re-sign-in (`?devam=1`) goes back to wherever it was opened from.
   */
  const sourceOf = (req: http.IncomingMessage, url: URL): SsoSource => {
    if (!adminOrigin) return "web";
    if (url.searchParams.has("devam")) return /(?:^|;\s*)gtts_kaynak=admin(?:;|$)/.test(req.headers.cookie ?? "") ? "admin" : "web";
    return url.searchParams.get("kaynak") === "admin" ? "admin" : "web";
  };
  /** The company used last in this browser opens again. */
  const lastCompany = (req: http.IncomingMessage) => /(?:^|;\s*)gtts_sirket=([0-9a-f-]{36})(?:;|$)/.exec(req.headers.cookie ?? "")?.[1];
  const companyCookie = (sirket: string) => `${COMPANY_COOKIE}=${sirket}; Path=${basePath}; HttpOnly; SameSite=Lax; Max-Age=31536000${secure}`;
  const newSession = (hesap: Session["hesap"], kisi: Person | null = null, yonetim = false): string => {
    const id = randomBytes(24).toString("base64url");
    sessions.set(id, { hesap, kisi, yonetim, expires: Date.now() + SESSION_MS });
    return `${COOKIE}=${id}; Path=${basePath}; HttpOnly; SameSite=Strict; Max-Age=${SESSION_MS / 1000}${secure}`;
  };
  /** The person's companies and open invitations; a failed lookup must not close an open session. */
  const companyInfo = async (s: Session) => {
    // Names by personnel number come from the first company; numbers mean other people elsewhere.
    const kisiler = !s.hesap || (s.hesap.sirket ?? HOME_COMPANY) !== HOME_COMPANY ? {} : Object.fromEntries(o.names);
    if (!sso || !s.kisi) return { kisiler };
    const r = await sso.companies.of(s.kisi.email).catch(() => null);
    return {
      kisiler,
      sirket_id: s.hesap?.sirket ?? null,
      sirketler: r?.accounts.map((a) => ({ id: a.sirket, ad: a.sirketAdi, tur: a.tur, yonetici: a.yonetici, askida: a.askida })) ?? [],
      davetler: r?.invites ?? [],
      yonetim: s.yonetim,
      sirket_kurulabilir: sso.openSignUp,
    };
  };
  const ssoErrorPage = (res: http.ServerResponse, err: unknown) => {
    if (!(err instanceof SsoError)) console.error(err);
    const metin = err instanceof SsoError ? err.message : SSO_MESSAGES.failed;
    const durum = err instanceof SsoError ? err.status : 500;
    sayfa(res, { ...sso!.page, altBaslik: "EKYP ile giriş", frameAncestors }, sonucSayfasi.girisHatasi(metin, `${base}/sso/giris`), {}, durum);
  };
  const SSO_ONLY = "SyncHUB'a EKYP hesabınla girilir; şifre kullanılmaz.";

  return async (req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<void> => {
    const p = url.pathname;

    if (sso && req.method === "GET" && p === "/panel/sso/giris") {
      try {
        const source = sourceOf(req, url);
        const { location, cookie } = await sso.client.begin({ kind: "panel", source }, source);
        const sourceCookie = `${SOURCE_COOKIE}=${source}; Path=${basePath}; HttpOnly; SameSite=Lax; Max-Age=${SESSION_MS / 500}${secure}`;
        return void res.writeHead(303, { location, "set-cookie": [cookie, sourceCookie], "cache-control": "no-store" }).end();
      } catch (err) {
        return ssoErrorPage(res, err);
      }
    }

    if (sso && req.method === "GET" && p === "/panel/sso/donus") {
      res.setHeader("set-cookie", sso.client.clearStateCookie());
      let sonuc: Awaited<ReturnType<EkypSso["finish"]>>;
      try {
        sonuc = await sso.client.finish(req, url);
      } catch (err) {
        return ssoErrorPage(res, err);
      }
      const person: Person = { email: sonuc.email, name: sonuc.name?.trim() || sonuc.email.split("@")[0]! };
      if (sonuc.purpose.kind === "device") return sso.onDeviceSignIn(req, res, sonuc.purpose.deviceCode, person);
      let uye: Awaited<ReturnType<Companies["enter"]>>;
      let yonetim = false;
      try {
        uye = await sso.companies.enter(person.email, person.name, sonuc.purpose.source);
        yonetim = sonuc.purpose.source === "admin" && (await sso.companies.managementOf(person.email)) !== null;
      } catch (err) {
        return ssoErrorPage(res, err instanceof CompanyError ? new SsoError(err.message, err.status) : err);
      }
      const hesap = uye.accounts.find((a) => a.sirket === lastCompany(req)) ?? uye.accounts[0] ?? null;
      if (!hesap && uye.invites.length === 0 && !sso.openSignUp) {
        console.log("EKYP sign-in refused: no active employee with this email");
        return ssoErrorPage(res, new SsoError(SSO_MESSAGES.notEmployee, 403));
      }
      // The previous session of this browser (maybe another person's) ends here.
      const eski = cookieId(req);
      if (eski) sessions.delete(eski);
      console.log(`EKYP sign-in: ${hesap?.id ?? "first run"}`);
      res.setHeader("set-cookie", [sso.client.clearStateCookie(), newSession(hesap, person, yonetim)]);
      return void res.writeHead(303, { location: `${base}/`, "cache-control": "no-store" }).end();
    }

    // Sign-out from EKYP: the EKYP web app opens this in a hidden frame when the person signs out of EKYP,
    // so the panel session ends with the EKYP one (the admin panel does the same with ?kaynak=admin). The
    // script tells the EKYP page it is done.
    if (sso && req.method === "GET" && p === "/panel/sso/cikis") {
      const id = cookieId(req);
      if (id) sessions.delete(id);
      const opener = sourceOf(req, url) === "admin" ? adminOrigin! : sso.client.cfg.webOrigin;
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        "set-cookie": clearCookie,
        "content-security-policy": `default-src 'none'; script-src 'self'; frame-ancestors ${frameAncestors}; base-uri 'none'`,
      });
      return void res.end(
        `<!doctype html><html lang="tr" data-ekyp-origin="${opener.replace(/[&<>"']/g, "")}"><meta charset="utf-8"><title>SyncHUB</title><script src="cikis.js"></script></html>`,
      );
    }
    if (sso && req.method === "GET" && p === "/panel/sso/cikis.js") {
      res.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-cache", "x-content-type-options": "nosniff" });
      return void res.end(
        `(function(){var o=document.documentElement.getAttribute("data-ekyp-origin");if(o&&window.parent!==window)window.parent.postMessage({synchub:"cikis"},o);})();`,
      );
    }

    // Göreli adresler (./assets, ./ben) /panel/ altında çözülsün.
    if (p === "/panel") return void res.writeHead(308, { location: `${base}/` }).end();

    // Giriş ve çıkış da başka sitenin formundan tetiklenemesin: panel başlığı ve JSON gövde.
    if ((p === "/panel/giris" || p === "/panel/cikis") && req.method === "POST") {
      if (req.headers["x-gtts-panel"] !== "1") return json(res, 403, { hata: "Panel başlığı eksik" });
      if (!isJson(req)) return json(res, 415, { hata: "JSON bekleniyor" });
    }

    if (p === "/panel/giris" && req.method === "POST") {
      if (sso) return json(res, 403, { hata: SSO_ONLY });
      let body: { email?: unknown; password?: unknown };
      try {
        body = JSON.parse(await readBody(req)) as typeof body;
      } catch {
        return json(res, 400, { hata: "Geçersiz istek" });
      }
      const email = typeof body.email === "string" ? body.email.trim().slice(0, 254) : "";
      const password = typeof body.password === "string" ? body.password : "";
      const ip = istemciIp(req);
      const user = await o.findUser(email);
      const hesap = user?.sub ?? `e:${email.toLowerCase()}`;
      const bekle = o.limit.bekle(hesap, ip);
      if (bekle > 0) return json(res, 429, { hata: beklemeMetni(bekle) }, { "retry-after": String(bekle) });
      const sonuc: GirisSonucu = user ? await o.checkPassword(user.sub, password) : (await o.passwords.check("", ""), "yanlis");
      if (!user || sonuc !== "tamam") {
        o.limit.hata(hesap, ip);
        await sleep(1000);
        return json(res, 401, { hata: sonuc === "sifresiz" ? SIFRESIZ : "E-posta ya da şifre hatalı" });
      }
      o.limit.basari(hesap);
      return json(res, 200, { tamam: true }, { "set-cookie": newSession({ id: user.sub, sub: user.sub, roller: user.roller }) });
    }

    if (p === "/panel/cikis" && req.method === "POST") {
      const id = cookieId(req);
      if (id) sessions.delete(id);
      return json(res, 200, { tamam: true }, { "set-cookie": clearCookie });
    }

    const s = session(req);

    if (p === "/panel/ben" && req.method === "GET") {
      if (!s) return json(res, 401, { hata: "Oturum yok" });
      const sirketBilgisi = await companyInfo(s);
      if (!s.hesap) return json(res, 200, { kurulum: true, ad_soyad: s.kisi!.name, eposta: s.kisi!.email, giris: "ekyp", ...sirketBilgisi });
      return json(res, 200, {
        crm_personel_id: s.hesap.sub,
        ad_soyad: s.hesap.adSoyad ?? o.names.get(s.hesap.sub) ?? s.hesap.sub,
        roller: s.hesap.roller,
        ...sirketBilgisi,
        // Ortak şifreyle girmiş (geçiş kipi) kişi de geçici şifreli sayılır: Hesabım'dan kendi şifresini belirlesin.
        sifre_gecici: !sso && (o.passwords.temporary(s.hesap.sub) || (o.ortakSifreGecisi && !o.passwords.has(s.hesap.sub))),
        // How people sign in: "ekyp" = with the EKYP account (no passwords here), "sifre" = email + password.
        giris: sso ? "ekyp" : "sifre",
      });
    }

    // Companies: switch, create, answer an invitation. Only with the EKYP sign-in, for the signed-in person.
    if (p.startsWith("/panel/sirket/") && req.method === "POST") {
      if (!s) return json(res, 401, { hata: "Oturum yok" });
      if (!sso || !s.kisi) return json(res, 403, { hata: "Şirketler yalnızca EKYP girişiyle kullanılır" });
      if (req.headers["x-gtts-panel"] !== "1") return json(res, 403, { hata: "Panel başlığı eksik" });
      if (!isJson(req)) return json(res, 415, { hata: "JSON bekleniyor" });
      let b: Record<string, unknown>;
      try {
        b = JSON.parse(await readBody(req)) as Record<string, unknown>;
      } catch {
        return json(res, 400, { hata: "Geçersiz istek" });
      }
      const { email, name } = s.kisi;
      try {
        let hesap: Account | null = null;
        if (p === "/panel/sirket/sec") {
          hesap = (await sso.companies.of(email)).accounts.find((a) => a.sirket === b.sirket_id) ?? null;
          if (!hesap) return json(res, 404, { hata: "Ekip ya da şirket bulunamadı" });
          if (hesap.askida) return json(res, 403, { hata: "Bu ekip EKYP yönetimi tarafından askıya alındı" });
        } else if (p === "/panel/sirket/kur") {
          if (!sso.openSignUp) return json(res, 403, { hata: "Ekip ya da şirket kurma henüz açık değil" });
          if (b.tur !== "SIRKET" && b.tur !== "KISISEL") return json(res, 400, { hata: "Geçersiz istek" });
          const ad = typeof b.ad === "string" ? b.ad.trim() : "";
          if (b.tur === "SIRKET" && (ad.length < 2 || ad.length > 120)) return json(res, 400, { hata: "Ekip ya da şirket adı 2 ile 120 karakter arasında olmalı" });
          if (b.tur === "SIRKET" && b.sozlesme !== PROCESSING_AGREEMENT_VERSION) return json(res, 400, { hata: "Veri işleme sözleşmesini kabul etmelisin; sayfayı yenileyip yeniden dene" });
          hesap = await sso.companies.create(email, name, b.tur, ad, PROCESSING_AGREEMENT_VERSION, s.yonetim);
        } else if (p === "/panel/sirket/davet") {
          if (typeof b.id !== "string" || typeof b.kabul !== "boolean") return json(res, 400, { hata: "Geçersiz istek" });
          hesap = await sso.companies.answer(email, name, b.id, b.kabul);
        } else return json(res, 404, { hata: "Bulunamadı" });
        if (!hesap) return json(res, 200, { tamam: true });
        s.hesap = hesap;
        console.log(`company opened: ${hesap.id}`);
        return json(res, 200, { tamam: true }, { "set-cookie": companyCookie(hesap.sirket) });
      } catch (err) {
        if (err instanceof CompanyError) return json(res, err.status, { hata: err.message });
        throw err;
      }
    }

    // All teams: only a management account signed in from the EKYP admin panel. Whether it still is one is asked each time.
    if (p === "/panel/yonetim/ekipler" || p.startsWith("/panel/yonetim/ekipler/")) {
      if (!s) return json(res, 401, { hata: "Oturum yok" });
      if (!sso || !s.kisi || !s.yonetim) return json(res, 403, { hata: "Bütün ekipleri yalnızca EKYP yönetim hesabı görür" });
      const id = p.slice("/panel/yonetim/ekipler/".length);
      if (id && !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)) return json(res, 404, { hata: "Ekip bulunamadı" });
      try {
        const yapan = await sso.companies.managementOf(s.kisi.email);
        if (!yapan) return json(res, 403, { hata: "Bütün ekipleri yalnızca EKYP yönetim hesabı görür" });
        if (req.method === "GET") return json(res, 200, id ? await sso.companies.team(id) : await sso.companies.teams());
        if (req.method !== "POST" || !id) return json(res, 405, { hata: "Desteklenmeyen yöntem" });
        if (req.headers["x-gtts-panel"] !== "1") return json(res, 403, { hata: "Panel başlığı eksik" });
        if (!isJson(req)) return json(res, 415, { hata: "JSON bekleniyor" });
        let degisiklik: TeamChange;
        try {
          // The Time Service validates it (TeamChangeRequest).
          degisiklik = JSON.parse(await readBody(req)) as TeamChange;
        } catch {
          return json(res, 400, { hata: "Geçersiz istek" });
        }
        const sonuc = await sso.companies.changeTeam(id, yapan, degisiklik);
        console.log(`team changed: ${id} ${degisiklik.islem} by ${yapan}`);
        return json(res, 200, sonuc);
      } catch (err) {
        if (err instanceof CompanyError) return json(res, err.status, { hata: err.message });
        throw err;
      }
    }

    // Şifre işlemleri: oturum, panel başlığı ve JSON gövde.
    const sifreIstegi = async (): Promise<Record<string, unknown> | null> => {
      if (!s?.hesap) return (json(res, 401, { hata: "Oturum yok" }), null);
      if (sso) return (json(res, 403, { hata: SSO_ONLY }), null);
      if (req.headers["x-gtts-panel"] !== "1") return (json(res, 403, { hata: "Panel başlığı eksik" }), null);
      if (!isJson(req)) return (json(res, 415, { hata: "JSON bekleniyor" }), null);
      try {
        return JSON.parse(await readBody(req)) as Record<string, unknown>;
      } catch {
        return (json(res, 400, { hata: "Geçersiz istek" }), null);
      }
    };

    if (p === "/panel/sifre" && req.method === "POST") {
      const b = await sifreIstegi();
      if (!b || !s || !active(s)) return;
      const ip = istemciIp(req);
      const bekle = o.limit.bekle(s.hesap.sub, ip);
      if (bekle > 0) return json(res, 429, { hata: beklemeMetni(bekle) }, { "retry-after": String(bekle) });
      if (typeof b.mevcut !== "string" || (await o.checkPassword(s.hesap.sub, b.mevcut)) !== "tamam") {
        o.limit.hata(s.hesap.sub, ip);
        await sleep(1000);
        return json(res, 403, { hata: "Mevcut şifre hatalı" });
      }
      const sorun = passwordProblem(b.yeni);
      if (sorun) return json(res, 400, { hata: sorun });
      if (b.yeni === b.mevcut) return json(res, 400, { hata: "Yeni şifre eskisiyle aynı olamaz" });
      await o.passwords.set(s.hesap.sub, b.yeni as string, false);
      dropSessions(s.hesap.sub, cookieId(req));
      console.log(`şifre değişti: ${s.hesap.sub} (kendisi)`);
      return json(res, 200, { tamam: true });
    }

    if (p === "/panel/personel-sifre" && req.method === "POST") {
      const b = await sifreIstegi();
      if (!b || !s || !active(s)) return;
      const sorun = passwordProblem(b.sifre);
      if (sorun) return json(res, 400, { hata: sorun });
      if (typeof b.employee_id !== "string" || !/^[0-9a-f-]{36}$/i.test(b.employee_id)) return json(res, 400, { hata: "Geçersiz istek" });
      // Kişinin personel numarası: panel karttan gönderir; göndermeyen istemcide personel listesinden.
      let no = typeof b.crm_personel_id === "string" ? b.crm_personel_id : null;
      try {
        if (!no) {
          const r = await upstream(s, req, "manage/employees?durum=aktif");
          const liste = r.ok ? ((await r.json()) as { personel: { id: string; crm_personel_id: string }[] }).personel : [];
          no = liste.find((k) => k.id === b.employee_id)?.crm_personel_id ?? null;
          if (!no) return json(res, 403, { hata: "Bu kişinin şifresini verme yetkin yok" });
        }
      } catch {
        return json(res, 502, { hata: "Sunucuya ulaşılamadı, biraz sonra yeniden dene." });
      }
      // Yetkiyi Zaman Servisi denetler (kapsam, kendisi, genel müdür, yöneticisi, kendinden geniş yetki), denetim
      // kaydına yazar ve kişiye bildirir. Hedefin token rolleri (İK, muhasebe, sistem yöneticisi) yalnızca CRM'de
      // bilinir: personel numarasıyla birlikte gönderilir, Zaman Servisi numaranın bu kişiye ait olduğunu denetler.
      let yanit: Response;
      try {
        yanit = await upstream(s, req, `manage/employees/${b.employee_id}/password-reset`, {
          method: "POST",
          body: JSON.stringify({ crm_personel_id: no, hedef_roller: o.fileRoles.get(no) ?? [] }),
        });
      } catch {
        return json(res, 502, { hata: "Sunucuya ulaşılamadı, biraz sonra yeniden dene." });
      }
      const govde = Buffer.from(await yanit.arrayBuffer());
      if (etkinDegil(s, yanit.status, govde)) return json(res, 401, { hata: KAPANDI }, { "set-cookie": clearCookie });
      if (!yanit.ok) {
        res.writeHead(yanit.status, { "content-type": yanit.headers.get("content-type") ?? "application/json", "cache-control": "no-store" });
        return void res.end(govde);
      }
      const hedef = JSON.parse(govde.toString("utf8")) as { crm_personel_id: string };
      await o.passwords.set(hedef.crm_personel_id, b.sifre as string, true);
      dropSessions(hedef.crm_personel_id);
      console.log(`geçici şifre verildi: ${hedef.crm_personel_id} (veren ${s.hesap.sub})`);
      return json(res, 200, { tamam: true });
    }

    if (p.startsWith("/panel/api/")) {
      if (!s) return json(res, 401, { hata: "Oturum yok" });
      if (!active(s)) return json(res, 409, { hata: "Önce bir şirket seç" });
      const method = req.method ?? "GET";
      if (!["GET", "POST", "PATCH", "PUT", "DELETE"].includes(method)) return json(res, 405, { hata: "Desteklenmeyen yöntem" });
      if (SIFIRLAMA_YOLU.test(p)) return json(res, 403, { hata: "Şifre sıfırlama kişinin kartından yapılır" });
      let body: string | undefined;
      let ilkSifre: string | undefined;
      /** Toplu aktarmada satır sırası → geçici şifre. */
      let topluSifre: (string | undefined)[] | undefined;
      if (method !== "GET") {
        if (req.headers["x-gtts-panel"] !== "1") return json(res, 403, { hata: "Panel başlığı eksik" });
        body = await readBody(req, 1_048_576);
        if (body && !isJson(req)) return json(res, 415, { hata: "JSON bekleniyor" });
        const isim = method === "POST" ? p.replace(/\/$/, "") : "";
        // İşe alırken verilen ilk şifre ayrılır; Zaman Servisine gitmez.
        if ((isim === "/panel/api/manage/employees" || isim === "/panel/api/manage/employees/import") && body) {
          let g: Record<string, unknown>;
          try {
            g = JSON.parse(body) as Record<string, unknown>;
          } catch {
            return json(res, 400, { hata: "Geçersiz istek" });
          }
          if (isim === "/panel/api/manage/employees" && "sifre" in g) {
            const sorun = passwordProblem(g.sifre);
            if (sorun) return json(res, 400, { hata: sorun });
            ilkSifre = g.sifre as string;
            delete g.sifre;
            body = JSON.stringify(g);
          }
          if (isim === "/panel/api/manage/employees/import" && Array.isArray(g.kisiler)) {
            const kisiler = g.kisiler as unknown[];
            topluSifre = [];
            for (const [i, k] of kisiler.entries()) {
              if (!k || typeof k !== "object" || !("sifre" in k)) continue;
              const kisi = k as Record<string, unknown>;
              const sorun = passwordProblem(kisi.sifre);
              if (sorun) return json(res, 400, { hata: `${i + 1}. kişi: ${sorun}` });
              topluSifre[i] = kisi.sifre as string;
              delete kisi.sifre;
            }
            body = JSON.stringify(g);
          }
        }
      }
      const target = new URL(`${o.apiUrl}/${p.slice("/panel/api/".length)}${url.search}`);
      if (!target.href.startsWith(`${o.apiUrl}/`)) return json(res, 400, { hata: "Geçersiz yol" });
      let up: Response;
      try {
        up = await upstream(s, req, target.href.slice(o.apiUrl.length + 1), { method, ...(body ? { body } : {}) });
      } catch (e) {
        console.error(`Zaman Servisine ulaşılamadı: ${e instanceof Error ? e.message : e}`);
        return json(res, 502, { hata: "Sunucuya ulaşılamadı, biraz sonra yeniden dene." });
      }
      const yanit = Buffer.from(await up.arrayBuffer());
      if (etkinDegil(s, up.status, yanit)) return json(res, 401, { hata: KAPANDI }, { "set-cookie": clearCookie });
      // EKYP sign-in: nobody has a password here; a first password sent while hiring is dropped.
      if (sso) {
        ilkSifre = undefined;
        topluSifre = undefined;
      }
      if (ilkSifre && up.status === 201) {
        const yeni = JSON.parse(yanit.toString("utf8")) as { crm_personel_id: string };
        try {
          await o.passwords.set(yeni.crm_personel_id, ilkSifre, true);
          console.log(`geçici şifre verildi: ${yeni.crm_personel_id} (işe alan ${s.hesap.sub})`);
        } catch (e) {
          console.error(e);
          return json(res, 500, { hata: "Personel eklendi ama şifresi kaydedilemedi; kartından yeniden şifre ver" });
        }
      }
      if (topluSifre && up.status === 200) {
        const sonuc = JSON.parse(yanit.toString("utf8")) as { uygulandi: boolean; satirlar: { sira: number; personel_no: string | null }[] };
        if (sonuc.uygulandi) {
          const kaydedilemeyen: string[] = [];
          for (const r of sonuc.satirlar) {
            const sifre = topluSifre[r.sira];
            if (!sifre || !r.personel_no) continue;
            try {
              await o.passwords.set(r.personel_no, sifre, true);
            } catch (e) {
              console.error(e);
              kaydedilemeyen.push(r.personel_no);
            }
          }
          console.log(`toplu aktarım: ${sonuc.satirlar.length} kişiye geçici şifre (aktaran ${s.hesap.sub})`);
          if (kaydedilemeyen.length > 0) {
            return json(res, 500, { hata: `Personel eklendi ama şu kişilerin şifresi kaydedilemedi; kartlarından yeniden şifre ver: ${kaydedilemeyen.join(", ")}` });
          }
        }
      }
      const ek = up.headers.get("content-disposition");
      res.writeHead(up.status, {
        "content-type": up.headers.get("content-type") ?? "application/octet-stream",
        "cache-control": "no-store",
        // Rapor dosyaları (CSV, XLSX) indirilirken dosya adı.
        ...(ek ? { "content-disposition": ek } : {}),
      });
      res.end(yanit);
      return;
    }

    // Uygulama olarak kurulma (PWA): manifest ve simgeler oturumsuz istenir (tarayıcı çerez göndermez).
    const kok = /^\/panel\/[A-Za-z0-9_-]+\.(?:png|webmanifest)$/.test(p);
    if (req.method === "GET" && (p === "/panel/" || p.startsWith("/panel/assets/") || kok)) {
      return serveStatic(res, p === "/panel/" ? "index.html" : p.slice("/panel/".length));
    }
    res.writeHead(404).end();
  };
}
