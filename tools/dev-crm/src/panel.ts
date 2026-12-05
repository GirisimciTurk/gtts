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
 *   GET  /panel/ben              oturumdaki kişi, roller, organizasyondaki adlar, şifre geçici mi
 *   POST /panel/sifre            {"mevcut","yeni"} → kişi kendi şifresini belirler
 *   POST /panel/personel-sifre   {"employee_id","sifre"} → yönetici geçici şifre verir (PERSONEL_DUZENLE)
 *   *    /panel/api/<yol>        Zaman Servisine /api/v1/<yol> (GET, POST, PATCH, PUT, DELETE)
 *
 * İşe alma (POST /panel/api/manage/employees) gövdesindeki `sifre` Zaman Servisine iletilmez: işe alma
 * başarılı olursa (yetkiyi Zaman Servisi denetler) yeni kişinin geçici şifresi olarak burada saklanır.
 */
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import type http from "node:http";
import path from "node:path";
import type { ManageMeResponse, ManagedEmployee } from "@gtts/api";
import { passwordProblem, type Passwords } from "./passwords.js";

interface PanelOptions {
  issuer: string;
  apiUrl: string;
  /** Derlenmiş panel klasörü (index.html, assets/). */
  staticDir: string;
  findUser: (email: string | null | undefined) => Promise<{ sub: string; roller: string[] } | undefined>;
  names: Map<string, string>;
  checkPassword: (sub: string, given: string | null | undefined) => Promise<boolean>;
  passwords: Passwords;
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
  /** Şifre değişince kişinin (isteği yapan oturum dışındaki) panel oturumları kapanır. */
  const dropSessions = (sub: string, keep?: string) => {
    for (const [id, x] of sessions) if (x.sub === sub && id !== keep) sessions.delete(id);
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
      if (!user || !(await o.checkPassword(user.sub, body.password))) {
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
        sifre_gecici: o.passwords.temporary(s.sub),
      });
    }

    // Şifre işlemleri: oturum, panel başlığı ve JSON gövde.
    const sifreIstegi = async (): Promise<Record<string, unknown> | null> => {
      if (!s) return (json(res, 401, { hata: "Oturum yok" }), null);
      if (req.headers["x-gtts-panel"] !== "1") return (json(res, 403, { hata: "Panel başlığı eksik" }), null);
      try {
        return JSON.parse(await readBody(req)) as Record<string, unknown>;
      } catch {
        return (json(res, 400, { hata: "Geçersiz istek" }), null);
      }
    };
    const zaman = async <T,>(sub: string, roller: string[], yol: string): Promise<T> => {
      const r = await fetch(`${o.apiUrl}/${yol}`, { headers: { authorization: `Bearer ${await o.issue(sub, roller)}` } });
      if (!r.ok) throw new Error(`${yol} → ${r.status}`);
      return (await r.json()) as T;
    };

    if (p === "/panel/sifre" && req.method === "POST") {
      const b = await sifreIstegi();
      if (!b || !s) return;
      if (typeof b.mevcut !== "string" || !(await o.checkPassword(s.sub, b.mevcut))) {
        await new Promise((r) => setTimeout(r, 1000));
        return json(res, 403, { hata: "Mevcut şifre hatalı" });
      }
      const sorun = passwordProblem(b.yeni);
      if (sorun) return json(res, 400, { hata: sorun });
      if (b.yeni === b.mevcut) return json(res, 400, { hata: "Yeni şifre eskisiyle aynı olamaz" });
      await o.passwords.set(s.sub, b.yeni as string, false);
      dropSessions(s.sub, cookieId(req));
      console.log(`şifre değişti: ${s.sub} (kendisi)`);
      return json(res, 200, { tamam: true });
    }

    if (p === "/panel/personel-sifre" && req.method === "POST") {
      const b = await sifreIstegi();
      if (!b || !s) return;
      const sorun = passwordProblem(b.sifre);
      if (sorun) return json(res, 400, { hata: sorun });
      // Yetki Zaman Servisinden: kişi kapsamda olmalı (PersonDrawer'daki kart düzenleme kuralının aynısı;
      // kendisi Hesabım'dan değiştirir, genel müdürün ve ayrılanın şifresi verilmez).
      const [ben, liste] = await Promise.all([
        zaman<ManageMeResponse>(s.sub, s.roller, "manage/me"),
        zaman<{ personel: ManagedEmployee[] }>(s.sub, s.roller, "manage/employees?durum=aktif").catch(() => ({ personel: [] as ManagedEmployee[] })),
      ]);
      const hedef = liste.personel.find((k) => k.id === b.employee_id);
      const kapsam = ben.yetkiler.find((y) => y.yetki === "PERSONEL_DUZENLE");
      const izinli =
        hedef && hedef.aktif && !hedef.genel_mudur && hedef.id !== ben.employee_id &&
        kapsam && (kapsam.sirket || (hedef.birim !== null && kapsam.birimler.includes(hedef.birim.id)));
      if (!izinli) return json(res, 403, { hata: "Bu kişinin şifresini verme yetkin yok" });
      await o.passwords.set(hedef.crm_personel_id, b.sifre as string, true);
      dropSessions(hedef.crm_personel_id);
      console.log(`geçici şifre verildi: ${hedef.crm_personel_id} (veren ${s.sub})`);
      return json(res, 200, { tamam: true });
    }

    if (p.startsWith("/panel/api/")) {
      if (!s) return json(res, 401, { hata: "Oturum yok" });
      const method = req.method ?? "GET";
      if (!["GET", "POST", "PATCH", "PUT", "DELETE"].includes(method)) return json(res, 405, { hata: "Desteklenmeyen yöntem" });
      let body: string | undefined;
      let ilkSifre: string | undefined;
      if (method !== "GET") {
        if (req.headers["x-gtts-panel"] !== "1") return json(res, 403, { hata: "Panel başlığı eksik" });
        body = await readBody(req, 1_048_576);
        if (body && !req.headers["content-type"]?.startsWith("application/json")) return json(res, 415, { hata: "JSON bekleniyor" });
        // İşe alırken verilen ilk şifre ayrılır; Zaman Servisine gitmez.
        if (method === "POST" && p === "/panel/api/manage/employees" && body) {
          let g: Record<string, unknown>;
          try {
            g = JSON.parse(body) as Record<string, unknown>;
          } catch {
            return json(res, 400, { hata: "Geçersiz istek" });
          }
          if ("sifre" in g) {
            const sorun = passwordProblem(g.sifre);
            if (sorun) return json(res, 400, { hata: sorun });
            ilkSifre = g.sifre as string;
            delete g.sifre;
            body = JSON.stringify(g);
          }
        }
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
      const yanit = Buffer.from(await upstream.arrayBuffer());
      if (ilkSifre && upstream.status === 201) {
        const yeni = JSON.parse(yanit.toString("utf8")) as { crm_personel_id: string };
        try {
          await o.passwords.set(yeni.crm_personel_id, ilkSifre, true);
          console.log(`geçici şifre verildi: ${yeni.crm_personel_id} (işe alan ${s.sub})`);
        } catch (e) {
          console.error(e);
          return json(res, 500, { hata: "Personel eklendi ama şifresi kaydedilemedi; kartından yeniden şifre verin" });
        }
      }
      const ek = upstream.headers.get("content-disposition");
      res.writeHead(upstream.status, {
        "content-type": upstream.headers.get("content-type") ?? "application/octet-stream",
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
