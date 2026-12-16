/**
 * Cihaz onayı sayfası (GET/POST /device): deneme panelinin giriş ekranıyla aynı görünüm (renkler
 * tools/deneme-panel/src/index.css'ten, koyu tema dahil). Satır içi stil dışında betik yok; sayfa
 * çerçevelenemez ve önbelleğe alınmaz.
 */
import { PRIVACY_NOTICE_URL } from "@gtts/api";
import type http from "node:http";

export const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const STIL = `
:root{color-scheme:light;--page:#f6f7f9;--surface:#fff;--ink:#191919;--ink-2:#666;--accent:#2370cd;--critical-ink:#b42324;--good-ink:#006c10;--ring:rgba(0,0,0,.1)}
@media (prefers-color-scheme:dark){:root{color-scheme:dark;--page:#0b0b0b;--surface:#191919;--ink:#efefef;--ink-2:#9c9c9c;--accent:#519ced;--critical-ink:#f07070;--good-ink:#53c556;--ring:rgba(255,255,255,.15)}}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:grid;place-items:center;padding:2rem 1rem;background:var(--page);color:var(--ink);font:14px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif}
main{width:100%;max-width:24rem}
.ust{display:flex;flex-direction:column;align-items:center;gap:.75rem;margin-bottom:2rem}
.ust img{width:7rem;height:7rem;border-radius:1.5rem;box-shadow:0 0 0 1px var(--ring),0 1px 2px rgba(0,0,0,.05)}
.ust span{font-size:.875rem;color:var(--ink-2)}
.kart{background:var(--surface);border-radius:1rem;padding:1.75rem;box-shadow:0 0 0 1px var(--ring),0 1px 2px rgba(0,0,0,.05)}
.kart>*+*{margin-top:1rem}
h1{margin:0;font-size:1.125rem;font-weight:600}
p{margin:0}
.ikincil{color:var(--ink-2);font-size:.875rem;margin-top:.25rem}
label{display:block}
label span{display:block;font-size:.875rem;font-weight:500;margin-bottom:.375rem}
input{width:100%;height:2.5rem;border:0;border-radius:.5rem;background:var(--page);color:inherit;padding:0 .75rem;font:inherit;font-size:16px;box-shadow:inset 0 0 0 1px var(--ring);outline:none}
input:focus{box-shadow:inset 0 0 0 2px var(--accent)}
input[name=user_code]{text-transform:uppercase;letter-spacing:.08em;font-variant-numeric:tabular-nums}
button{width:100%;height:2.5rem;border:0;border-radius:.5rem;font:inherit;font-weight:500;cursor:pointer}
button:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.birincil{background:var(--accent);color:#fff}
.ikinci{background:transparent;color:var(--ink);box-shadow:inset 0 0 0 1px var(--ring)}
.dugmeler{display:grid;gap:.5rem}
.form{display:grid;gap:1rem}
.form button{margin-top:.25rem}
.uyari{border-radius:.5rem;padding:.5rem .75rem;font-size:.875rem;background:color-mix(in srgb,var(--critical-ink) 10%,transparent);color:var(--critical-ink)}
.bilgi{border-radius:.5rem;padding:.75rem;font-size:.875rem;background:var(--page);box-shadow:inset 0 0 0 1px var(--ring)}
.aydinlatma ul{margin:.375rem 0 0;padding-left:1.125rem}
.aydinlatma p{margin-top:.5rem}
.secim{border:0;margin:0;padding:0;display:grid;gap:.375rem}
.secim legend{font-size:.875rem;font-weight:500;padding:0;margin-bottom:.375rem}
.secim label{display:flex;align-items:center;gap:.625rem;border-radius:.5rem;padding:.5rem .75rem;box-shadow:inset 0 0 0 1px var(--ring);cursor:pointer}
.secim label:has(input:checked){box-shadow:inset 0 0 0 2px var(--accent)}
.secim input{width:auto;height:auto;box-shadow:none}
.secim label span{margin:0}
.tamam{color:var(--good-ink)}
.alt{margin-top:1.5rem;text-align:center;font-size:.75rem;color:var(--ink-2)}
a{color:var(--accent)}
`;

export interface SayfaOptions {
  /** SyncHUB logosu (img src: panelin derlenmiş logosu ya da veri adresi). */
  logo: string;
  favicon: string;
  /** Extra form-action source (the EKYP origin the device page's form redirects to). */
  formAction?: string;
  /** Subtitle under the logo (default "Bilgisayar kaydı"). */
  altBaslik?: string;
  /** CSP frame-ancestors value (default 'none'; EKYP sign-in pages may open inside the EKYP frame). */
  frameAncestors?: string;
}

export function sayfa(res: http.ServerResponse, o: SayfaOptions, govde: string, ek: Record<string, string> = {}, durum = 200): void {
  res
    .writeHead(durum, {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
      // form-action: the device page's EKYP step redirects the form submission to EKYP's sign-in.
      "content-security-policy": `default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; form-action 'self'${o.formAction ? ` ${o.formAction}` : ""}; frame-ancestors ${o.frameAncestors ?? "'none'"}; base-uri 'none'`,
      ...ek,
    })
    .end(
      `<!doctype html><html lang="tr"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">` +
        `<title>SyncHUB · ${esc(o.altBaslik ?? "Bilgisayar kaydı")}</title>${o.favicon}<style>${STIL}</style>` +
        `<main><div class="ust">${o.logo ? `<img src="${esc(o.logo)}" alt="SyncHUB">` : "<strong>SyncHUB</strong>"}<span>${esc(o.altBaslik ?? "Bilgisayar kaydı")}</span></div>` +
        `<div class="kart">${govde}</div>` +
        `<p class="alt">SyncHUB saati çalışma süreni ve görevlerini kaydeder.</p></main></html>`,
    );
}

export function girisFormu(o: { csrf: string; kod: string; eposta?: string; uyari?: string; gelistirme?: string }): string {
  return `<div><h1>Bilgisayarını kaydet</h1>
    <p class="ikincil">SyncHUB kurulumunun gösterdiği kodu, şirket e-postanı ve şifreni gir. Sonraki adımda kaydı onaylarsın.</p></div>
    ${o.gelistirme ? `<p class="bilgi">${esc(o.gelistirme)}</p>` : ""}
    ${o.uyari ? `<p class="uyari" role="alert">${esc(o.uyari)}</p>` : ""}
    <form method="post" class="form">
      <input type="hidden" name="adim" value="giris"><input type="hidden" name="csrf" value="${esc(o.csrf)}">
      <label><span>Kod</span><input name="user_code" value="${esc(o.kod)}" required autocomplete="off" autocapitalize="characters" spellcheck="false" ${o.kod ? "" : "autofocus"}></label>
      <label><span>E-posta</span><input name="email" type="email" value="${esc(o.eposta ?? "")}" required autocomplete="username" ${o.kod && !o.eposta ? "autofocus" : ""}></label>
      <label><span>Şifre</span><input name="password" type="password" required autocomplete="current-password" ${o.kod && o.eposta ? "autofocus" : ""}></label>
      <button class="birincil">Devam</button>
    </form>`;
}

/** Device page with EKYP sign-in: only the code; who approves is decided by the EKYP sign-in that follows. */
export function ekypKodFormu(o: { csrf: string; kod: string; uyari?: string }): string {
  return `<div><h1>Bilgisayarını kaydet</h1>
    <p class="ikincil">SyncHUB kurulumunun gösterdiği kodu gir. Sonra EKYP hesabınla giriş yapar ve kaydı onaylarsın.</p></div>
    ${o.uyari ? `<p class="uyari" role="alert">${esc(o.uyari)}</p>` : ""}
    <form method="post" class="form">
      <input type="hidden" name="adim" value="giris"><input type="hidden" name="csrf" value="${esc(o.csrf)}">
      <label><span>Kod</span><input name="user_code" value="${esc(o.kod)}" required autocomplete="off" autocapitalize="characters" spellcheck="false" autofocus></label>
      <button class="birincil">EKYP ile devam et</button>
    </form>`;
}

/** What the agent records and who sees it, before the person approves. Keep in step with the agent (event types, MAC). */
function aydinlatma(hesaplar: { sirketAdi: string; tur: "SIRKET" | "KISISEL" }[]): string {
  const sirketler = hesaplar.filter((h) => h.tur === "SIRKET").map((h) => h.sirketAdi).filter(Boolean);
  const kisisel = hesaplar.some((h) => h.tur === "KISISEL");
  const gorenler = [
    hesaplar.some((h) => h.tur === "SIRKET") ? `${sirketler.length ? `${sirketler.map(esc).join(", ")} içinde ` : ""}sen, yöneticilerin ve insan kaynakları` : "",
    kisisel ? "kişisel alanında yalnızca sen" : "",
  ].filter(Boolean).join("; ");
  return `<div class="bilgi aydinlatma"><strong>Neler kaydedilir?</strong>
      <ul><li>Bilgisayarı açtığın, kilitlediğin, uyuttuğun ve başında olmadığın anların saati</li>
      <li>Ofiste olup olmadığını anlamak için bağlı olduğun ağın donanım adresi</li>
      <li>Bilgisayarının adı ve işletim sistemi</li></ul>
      <p><strong>Kaydedilmez:</strong> ekran görüntüsü, yazdıkların, açtığın siteler ve programlar.</p>
      <p><strong>Kim görür?</strong> ${gorenler.charAt(0).toLocaleUpperCase("tr")}${gorenler.slice(1)}.</p>
      <p>Kayıt mesainden bir saat önce başlar, iki saat sonra durur. İstediğin an saatin yanındaki simgeden takibi duraklatabilirsin.</p>
      <p><a href="${PRIVACY_NOTICE_URL}" target="_blank" rel="noopener">Aydınlatma metninin tamamı</a></p></div>`;
}

const PLATFORM: Record<string, string> = { windows: "Windows", linux: "Linux", macos: "macOS" };

export function onayFormu(o: { csrf: string; onay: string; hesaplar: { id: string; adSoyad: string; sirketAdi: string; tur: "SIRKET" | "KISISEL" }[]; eposta: string; cihazAdi?: string; platform?: string }): string {
  const tek = o.hesaplar[0]!;
  const coklu = o.hesaplar.length > 1;
  const platform = o.platform ? (PLATFORM[o.platform.toLowerCase()] ?? o.platform) : "";
  const kaynak = o.cihazAdi
    ? `Bu kod <strong>${esc(o.cihazAdi)}</strong>${platform ? ` (${esc(platform)})` : ""} bilgisayarından istendi; senin bilgisayarın değilse onaylama.`
    : `Bu kod${platform ? ` bir ${esc(platform)} bilgisayarından` : ""} istendi. Kodu kendi bilgisayarındaki SyncHUB kurulumundan almadıysan onaylama.`;
  return `<div><h1>Kaydı onayla</h1><p class="ikincil">${esc(tek.adSoyad)} · ${esc(o.eposta)}</p></div>
    <p class="bilgi">${kaynak}</p>
    <form method="post" class="dugmeler">
      ${coklu ? `<fieldset class="secim"><legend>Bu bilgisayar hangi şirkete kaydedilsin?</legend>${o.hesaplar.map((h, i) => `<label><input type="radio" name="hesap" value="${esc(h.id)}" ${i === 0 ? "checked" : ""} required><span>${esc(h.sirketAdi)}${h.tur === "KISISEL" ? " (yalnızca sen)" : ""}</span></label>`).join("")}</fieldset>` : ""}
      ${aydinlatma(o.hesaplar)}
      <input type="hidden" name="adim" value="karar"><input type="hidden" name="csrf" value="${esc(o.csrf)}"><input type="hidden" name="onay" value="${esc(o.onay)}">
      <button class="birincil" name="karar" value="onayla" autofocus>Onayla</button>
      <button class="ikinci" name="karar" value="reddet">Reddet</button>
    </form>`;
}

export const sonucSayfasi = {
  onaylandi: (adSoyad: string, sirketAdi = "") =>
    `<div><h1 class="tamam">Cihaz onaylandı</h1></div>
     <p>Bu bilgisayar <strong>${esc(adSoyad)}</strong> adına${sirketAdi ? ` <strong>${esc(sirketAdi)}</strong> altında` : ""} kaydedildi. Bu sekmeyi kapatabilirsin; SyncHUB saatin yanındaki simgede çalışıyor.</p>`,
  reddedildi: () =>
    `<div><h1>Kayıt reddedildi</h1></div>
     <p>Bu kodu isteyen bilgisayar kaydedilmedi. Kodu sana başkası verdiyse yöneticine haber ver.</p>`,
  girisHatasi: (metin: string, yeniden: string) =>
    `<div><h1>Giriş yapılamadı</h1></div><p class="uyari" role="alert">${esc(metin)}</p><p><a href="${esc(yeniden)}">Yeniden dene</a></p>`,
  hata: (metin: string, yeniden: string) =>
    `<div><h1>Kayıt tamamlanmadı</h1></div><p class="uyari" role="alert">${esc(metin)}</p><p><a href="${esc(yeniden)}">Baştan başla</a></p>`,
};
