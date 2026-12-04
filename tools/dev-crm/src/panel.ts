/**
 * Deneme paneli: gerçek CRM ekranları gelene kadar Zaman Servisinin yanıtlarını tarayıcıda görmek için.
 * Salt okunur: oturumdaki kişi adına kısa ömürlü CRM token'ı üretip yalnızca GET isteklerini Zaman
 * Servisine iletir; yetkiyi Zaman Servisi uygular (çalışan kendi gününü, yönetici ekibini görür).
 * Token tarayıcıya verilmez; oturum HttpOnly çerezle tutulur.
 */
import { randomBytes } from "node:crypto";
import type http from "node:http";

interface PanelOptions {
  issuer: string;
  apiUrl: string;
  users: Map<string, { sub: string; roller: string[] }>;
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

async function readBody(req: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > 16_384) throw new Error("gövde çok büyük");
    chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export function panelHandler(o: PanelOptions) {
  const base = `${o.issuer}/panel`;
  const basePath = new URL(base).pathname;
  const secure = base.startsWith("https://") ? "; Secure" : "";
  const sessions = new Map<string, Session>();

  const session = (req: http.IncomingMessage): Session | null => {
    const m = /(?:^|;\s*)gtts_deneme=([A-Za-z0-9_-]+)/.exec(req.headers.cookie ?? "");
    const s = m ? sessions.get(m[1]!) : undefined;
    if (!s) return null;
    if (s.expires < Date.now()) {
      sessions.delete(m![1]!);
      return null;
    }
    return s;
  };

  const page = (res: http.ServerResponse, body: string, status = 200): void =>
    void res
      .writeHead(status, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "content-security-policy": "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; frame-ancestors 'none'",
      })
      .end(body);

  return async (req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<void> => {
    const path = url.pathname;

    if (path === "/panel/giris" && req.method === "POST") {
      const form = new URLSearchParams(await readBody(req));
      const user = o.users.get(form.get("email")?.trim().toLowerCase() ?? "");
      if (!user || !o.checkPassword(form.get("password"))) {
        await new Promise((r) => setTimeout(r, 1000));
        return page(res, loginPage(base, "E-posta ya da şifre hatalı."), 401);
      }
      const id = randomBytes(24).toString("base64url");
      sessions.set(id, { sub: user.sub, roller: user.roller, expires: Date.now() + SESSION_MS });
      res
        .writeHead(303, {
          location: base,
          "set-cookie": `${COOKIE}=${id}; Path=${basePath}; HttpOnly; SameSite=Strict; Max-Age=${SESSION_MS / 1000}${secure}`,
        })
        .end();
      return;
    }

    if (path === "/panel/cikis" && req.method === "POST") {
      const m = /(?:^|;\s*)gtts_deneme=([A-Za-z0-9_-]+)/.exec(req.headers.cookie ?? "");
      if (m) sessions.delete(m[1]!);
      res.writeHead(303, { location: base, "set-cookie": `${COOKIE}=; Path=${basePath}; Max-Age=0${secure}` }).end();
      return;
    }

    const s = session(req);

    if (path.startsWith("/panel/api/")) {
      if (!s) return void res.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ hata: "Oturum yok" }));
      if (req.method !== "GET") return void res.writeHead(405).end();
      const target = new URL(`${o.apiUrl}/${path.slice("/panel/api/".length)}${url.search}`);
      if (!target.href.startsWith(`${o.apiUrl}/`)) return void res.writeHead(400).end();
      const upstream = await fetch(target, { headers: { authorization: `Bearer ${await o.issue(s.sub, s.roller)}` } });
      res.writeHead(upstream.status, {
        "content-type": upstream.headers.get("content-type") ?? "application/octet-stream",
        "cache-control": "no-store",
      });
      res.end(Buffer.from(await upstream.arrayBuffer()));
      return;
    }

    if (path === "/panel" && req.method === "GET") {
      if (!s) return page(res, loginPage(base));
      return page(res, appPage(base, o.names.get(s.sub) ?? s.sub, s.roller));
    }
    res.writeHead(404).end();
  };
}

const style = `
  :root { color-scheme: light dark; --kenar: #8884; --soluk: #8888; }
  body { font: 15px/1.45 system-ui, sans-serif; margin: 0; }
  header { display: flex; gap: 1rem; align-items: center; padding: .6rem 1.2rem; border-bottom: 1px solid var(--kenar); }
  header h1 { font-size: 1.05rem; margin: 0; flex: 1; }
  nav { display: flex; flex-wrap: wrap; gap: .3rem; padding: .6rem 1.2rem; border-bottom: 1px solid var(--kenar); }
  nav button { border: 1px solid var(--kenar); background: none; color: inherit; border-radius: 6px; padding: .3rem .7rem; cursor: pointer; font: inherit; }
  nav button[aria-current="true"] { background: #2563eb; border-color: #2563eb; color: #fff; }
  main { padding: 1rem 1.2rem 3rem; }
  .ayar { display: flex; gap: .8rem; align-items: center; margin-bottom: 1rem; flex-wrap: wrap; }
  .not { color: var(--soluk); font-size: .9rem; }
  table { border-collapse: collapse; margin: .3rem 0 1rem; }
  th, td { border: 1px solid var(--kenar); padding: .25rem .5rem; text-align: left; vertical-align: top; }
  th { font-weight: 600; background: #8881; }
  dl { display: grid; grid-template-columns: max-content 1fr; gap: .2rem 1rem; margin: .3rem 0 1rem; }
  dt { font-weight: 600; }
  dd { margin: 0; }
  .hata { color: #dc2626; }
  form.giris { max-width: 22rem; margin: 4rem auto; display: grid; gap: .7rem; }
  input, select { font: inherit; padding: .3rem .4rem; }
`;

function loginPage(base: string, error?: string) {
  return `<!doctype html><html lang="tr"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>GTTS deneme paneli</title><style>${style}</style>
<form class="giris" method="post" action="${esc(base)}/giris">
  <h2>GTTS deneme paneli</h2>
  <p class="not">Gerçek CRM ekranları gelene kadar Zaman Servisini denemek için. Ajan girişindeki e-posta ve şifre.</p>
  ${error ? `<p class="hata">${esc(error)}</p>` : ""}
  <label>Şirket e-postası<br><input name="email" type="email" required autofocus></label>
  <label>Şifre<br><input name="password" type="password" required></label>
  <button>Giriş</button>
</form></html>`;
}

function appPage(base: string, name: string, roller: string[]) {
  const config = JSON.stringify({ api: `${base}/api`, yonetici: roller.includes("SISTEM_YONETICISI") }).replace(/</g, "\\u003c");
  return `<!doctype html><html lang="tr"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>GTTS deneme paneli</title><style>${style}</style>
<header><h1>GTTS deneme paneli</h1><span>${esc(name)}</span>
  <form method="post" action="${esc(base)}/cikis"><button>Çıkış</button></form></header>
<nav id="sekmeler"></nav>
<main><div class="ayar" id="ayar"></div><div id="icerik"></div></main>
<script>
const AYAR = ${config};
const bugun = () => new Date().toLocaleDateString("sv-SE");
const gunOnce = (n) => { const d = new Date(); d.setDate(d.getDate() - n); return d.toLocaleDateString("sv-SE"); };
const SEKMELER = [
  { ad: "Benim günüm", tarih: true, yol: (t) => "me/day/" + t },
  { ad: "Haftam", tarih: true, yol: (t) => "me/week?tarih=" + t },
  { ad: "İzin bakiyem", yol: () => "me/leave-balance" },
  { ad: "Canlı durum", yol: () => "presence/live", not: "Yalnızca durum ve geliş saati; süre gösterilmez." },
  { ad: "Ekip planları", tarih: true, yol: (t) => "plans?tarih=" + t },
  { ad: "Günlük özetler", yol: () => "summaries?from=" + gunOnce(7) + "&to=" + bugun(), not: "Son 7 günün kapanmış günleri (gün, gece yarısından sonra kapanır)." },
  { ad: "İstisnalar", tarih: true, yol: (t) => "exceptions?tarih=" + t },
  { ad: "Bildirimler", yol: () => "notifications" },
  { ad: "Verimi kim gördü", yol: () => "me/access-log" },
  ...(AYAR.yonetici ? [
    { ad: "Cihazlar", yol: () => "admin/devices" },
    { ad: "Ofisler", yol: () => "admin/offices" },
    { ad: "Sistem sağlığı", yol: () => "admin/health" },
  ] : []),
];
const ZAMAN = /^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}/;
function deger(v) {
  if (v === null || v === undefined) return document.createTextNode("—");
  if (typeof v === "boolean") return document.createTextNode(v ? "evet" : "hayır");
  if (typeof v === "string" && ZAMAN.test(v)) return document.createTextNode(new Date(v).toLocaleString("tr-TR"));
  if (Array.isArray(v)) {
    if (v.length === 0) return document.createTextNode("(boş)");
    if (v.every((x) => x && typeof x === "object" && !Array.isArray(x))) {
      const t = document.createElement("table");
      const keys = [...new Set(v.flatMap(Object.keys))];
      const h = t.insertRow();
      for (const k of keys) { const th = document.createElement("th"); th.textContent = k; h.append(th); }
      for (const x of v) { const r = t.insertRow(); for (const k of keys) r.insertCell().append(deger(x[k])); }
      return t;
    }
    return document.createTextNode(v.map((x) => typeof x === "object" ? JSON.stringify(x) : String(x)).join(", "));
  }
  if (typeof v === "object") {
    const dl = document.createElement("dl");
    for (const [k, x] of Object.entries(v)) {
      const dt = document.createElement("dt"); dt.textContent = k;
      const dd = document.createElement("dd"); dd.append(deger(x));
      dl.append(dt, dd);
    }
    return dl;
  }
  return document.createTextNode(String(v));
}
let secili = 0, tarih = bugun();
async function goster() {
  const s = SEKMELER[secili];
  document.querySelectorAll("nav button").forEach((b, i) => b.setAttribute("aria-current", String(i === secili)));
  const ayar = document.getElementById("ayar");
  ayar.replaceChildren();
  if (s.tarih) {
    const inp = Object.assign(document.createElement("input"), { type: "date", value: tarih });
    inp.onchange = () => { tarih = inp.value; goster(); };
    ayar.append(inp);
  }
  const yenile = Object.assign(document.createElement("button"), { textContent: "Yenile", onclick: goster });
  ayar.append(yenile);
  if (s.not) ayar.append(Object.assign(document.createElement("span"), { className: "not", textContent: s.not }));
  const icerik = document.getElementById("icerik");
  icerik.textContent = "Yükleniyor…";
  try {
    const r = await fetch(AYAR.api + "/" + s.yol(tarih));
    if (r.status === 401 && (await r.clone().json().catch(() => ({}))).hata === "Oturum yok") { location.reload(); return; }
    const body = await r.json().catch(() => null);
    icerik.replaceChildren();
    if (!r.ok) {
      const p = Object.assign(document.createElement("p"), { className: "hata", textContent: r.status + ": " + (body?.hata ?? "hata") });
      icerik.append(p);
      return;
    }
    icerik.append(deger(body));
  } catch (e) {
    icerik.textContent = "Bağlantı hatası: " + e;
  }
}
const nav = document.getElementById("sekmeler");
SEKMELER.forEach((s, i) => nav.append(Object.assign(document.createElement("button"), { textContent: s.ad, onclick: () => { secili = i; goster(); } })));
goster();
</script></html>`;
}
