/**
 * Deneme paneli (tools/deneme-panel, React): gerçek CRM ekranları gelene kadar ürünü tarayıcıdan
 * kullanmak için. Oturumdaki kişi adına kısa ömürlü CRM token'ı üretip istekleri Zaman Servisine
 * iletir; yetkiyi Zaman Servisi uygular (çalışan kendi gününü, yönetici ekibini görür; yönetim
 * işlemleri /manage yetkilerine bağlı). Token tarayıcıya verilmez; oturum HttpOnly, SameSite=Strict
 * çerezle tutulur. Yazma istekleri (POST/PATCH/PUT/DELETE) ayrıca `x-gtts-panel: 1` başlığı ve JSON
 * gövde ister (başka sitenin form gönderimiyle tetiklenemez).
 *
 *   GET  /panel/                 derlenmiş uygulama (DEV_CRM_PANEL_DIR, varsayılan tools/deneme-panel/dist)
 *   POST /panel/giris            {"email","password"} → çerez
 *   POST /panel/cikis
 *   GET  /panel/ben              oturumdaki kişi, roller ve organizasyondaki adlar
 *   *    /panel/api/<yol>        Zaman Servisine /api/v1/<yol> (GET, POST, PATCH, PUT, DELETE)
 */
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import type http from "node:http";
import path from "node:path";

interface PanelOptions {
  issuer: string;
  apiUrl: string;
  /** Derlenmiş panel klasörü (index.html, assets/). */
  staticDir: string;
  findUser: (email: string | null | undefined) => Promise<{ sub: string; roller: string[] } | undefined>;
  names: Map<string, string>;
  checkPassword: (given: string | null | undefined) => boolean;
  issue: (sub: string, roller: string[]) => Promise<string>;
}

interface Session {
  sub: string;
  roller: string[];
  expires: number;
}

const SESSION_MS = 12 * 3_600_000;
const COOKIE = "gtts_deneme";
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

export function panelHandler(o: PanelOptions) {
  const base = `${o.issuer}/panel`;
  const basePath = new URL(base).pathname;
  const secure = base.startsWith("https://") ? "; Secure" : "";
  const sessions = new Map<string, Session>();
  const root = path.resolve(o.staticDir);
  if (!existsSync(path.join(root, "index.html"))) {
    console.warn(`deneme paneli derlenmemiş: ${root}/index.html yok (pnpm --filter @gtts/deneme-panel build)`);
  }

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

  const serveStatic = async (res: http.ServerResponse, rel: string) => {
    const file = path.resolve(root, rel);
    if (!file.startsWith(root + path.sep) || !existsSync(file)) return void res.writeHead(404).end();
    res.writeHead(200, {
      "content-type": TYPES[path.extname(file)] ?? "application/octet-stream",
      "cache-control": rel.startsWith("assets/") ? "public, max-age=31536000, immutable" : "no-cache",
      "x-content-type-options": "nosniff",
      ...(rel === "index.html"
        ? { "content-security-policy": "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'" }
        : {}),
    });
    res.end(await readFile(file));
  };

  return async (req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<void> => {
    const p = url.pathname;

    // Göreli adresler (./assets, ./ben) /panel/ altında çözülsün.
    if (p === "/panel") return void res.writeHead(308, { location: `${base}/` }).end();

    if (p === "/panel/giris" && req.method === "POST") {
      let body: { email?: string; password?: string } = {};
      try {
        body = JSON.parse(await readBody(req)) as typeof body;
      } catch {
        return json(res, 400, { hata: "Geçersiz istek" });
      }
      const user = await o.findUser(body.email);
      if (!user || !o.checkPassword(body.password)) {
        await new Promise((r) => setTimeout(r, 1000));
        return json(res, 401, { hata: "E-posta ya da şifre hatalı" });
      }
      const id = randomBytes(24).toString("base64url");
      sessions.set(id, { sub: user.sub, roller: user.roller, expires: Date.now() + SESSION_MS });
      return json(res, 200, { tamam: true }, {
        "set-cookie": `${COOKIE}=${id}; Path=${basePath}; HttpOnly; SameSite=Strict; Max-Age=${SESSION_MS / 1000}${secure}`,
      });
    }

    if (p === "/panel/cikis" && req.method === "POST") {
      const id = cookieId(req);
      if (id) sessions.delete(id);
      return json(res, 200, { tamam: true }, { "set-cookie": `${COOKIE}=; Path=${basePath}; Max-Age=0${secure}` });
    }

    const s = session(req);

    if (p === "/panel/ben" && req.method === "GET") {
      if (!s) return json(res, 401, { hata: "Oturum yok" });
      return json(res, 200, {
        crm_personel_id: s.sub,
        ad_soyad: o.names.get(s.sub) ?? s.sub,
        roller: s.roller,
        kisiler: Object.fromEntries(o.names),
      });
    }

    if (p.startsWith("/panel/api/")) {
      if (!s) return json(res, 401, { hata: "Oturum yok" });
      const method = req.method ?? "GET";
      if (!["GET", "POST", "PATCH", "PUT", "DELETE"].includes(method)) return json(res, 405, { hata: "Desteklenmeyen yöntem" });
      let body: string | undefined;
      if (method !== "GET") {
        if (req.headers["x-gtts-panel"] !== "1") return json(res, 403, { hata: "Panel başlığı eksik" });
        body = await readBody(req, 1_048_576);
        if (body && !req.headers["content-type"]?.startsWith("application/json")) return json(res, 415, { hata: "JSON bekleniyor" });
      }
      const target = new URL(`${o.apiUrl}/${p.slice("/panel/api/".length)}${url.search}`);
      if (!target.href.startsWith(`${o.apiUrl}/`)) return json(res, 400, { hata: "Geçersiz yol" });
      const upstream = await fetch(target, {
        method,
        headers: {
          authorization: `Bearer ${await o.issue(s.sub, s.roller)}`,
          ...(body ? { "content-type": "application/json" } : {}),
        },
        ...(body ? { body } : {}),
      });
      const ek = upstream.headers.get("content-disposition");
      res.writeHead(upstream.status, {
        "content-type": upstream.headers.get("content-type") ?? "application/octet-stream",
        "cache-control": "no-store",
        // Rapor dosyaları (CSV, XLSX) indirilirken dosya adı.
        ...(ek ? { "content-disposition": ek } : {}),
      });
      res.end(Buffer.from(await upstream.arrayBuffer()));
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
