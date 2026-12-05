// Pencerelerin ortak yardımcıları. Sunucu çağrıları ajan servisi üzerinden yapılır (Rust: api komutu).
import { EN } from "./ceviri.js";
const { invoke } = window.__TAURI__.core;

export const pencereVerisi = () => invoke("pencere_verisi");
export const kapat = () => invoke("kapat");

/** Sunucu çağrısı; { durum, govde } döner. Ağ ya da servis hatasında durum 0. */
export function api(method, path, govde = null) {
  const p = invoke("api", { method, path, govde })
    .catch((e) => ({ durum: 0, govde: { hata: String(e) } }))
    .then((y) => {
      // Ajan servisine ulaşılamadı (0), sunucuya ulaşılamadı (502) ya da sunucu hatası: hata kaydına.
      if (y.durum === 0 || y.durum >= 500) {
        const yol = path.split("?")[0].replace(/[0-9a-f]{8}-[0-9a-f-]{27}/gi, ":id").replace(/\d{4}-\d{2}-\d{2}/g, ":tarih");
        hataBildir("UYARI", `sunucu çağrısı başarısız: ${method} ${yol}`, { durum: y.durum, hata: y.govde?.hata ?? null });
      }
      return y;
    });
  acilisCagrisi(p);
  return p;
}

// ───────────── Hata kaydı ─────────────
// Pencerede yakalanmayan JavaScript hataları ve başarısız sunucu çağrıları ajanın hata kaydına gider
// (panelde Sistem → Hatalar); ajan dakikada bir sunucuya gönderir. Pencere başına en fazla 20 ayrı hata.
const PENCERE = location.pathname.split("/").pop()?.replace(/\.html$/, "") || "?";
const bildirilen = new Set();
export function hataBildir(duzey, mesaj, ayrinti = {}) {
  const anahtar = `${duzey}|${mesaj}`;
  if (bildirilen.has(anahtar) || bildirilen.size >= 20) return;
  bildirilen.add(anahtar);
  const hata = {
    kaynak: "PENCERE",
    duzey,
    bilesen: PENCERE,
    mesaj: String(mesaj).slice(0, 2000) || "?",
    ayrinti,
    zaman: new Date().toISOString(),
    adet: 1,
  };
  invoke("api", { method: "POST", path: "/agent/errors", govde: { hatalar: [hata] } }).catch(() => {});
}
addEventListener("error", (e) =>
  hataBildir("HATA", e.message || "betik hatası", { dosya: e.filename?.split("/").pop(), satir: e.lineno, sutun: e.colno, yigin: e.error?.stack }));
addEventListener("unhandledrejection", (e) =>
  hataBildir("HATA", e.reason?.message ?? String(e.reason), { tur: "yakalanmamış söz reddi", yigin: e.reason?.stack }));

// ───────────── Tercihler (Ayarlar) ─────────────
// Dil, bölge biçimi, saat sistemi, para birimi ve haftanın ilk günü sunucuda kişi başına saklanır
// (GET/PUT /agent/preferences). Pencereler açılırken beklememek için son bilinen değer yerel depoda
// tutulur; sunucudaki değer arka planda okunur.

const DEPO = "gtts.tercihler";
const VARSAYILAN = { dil: "tr", bolge: "tr-TR", saat_sistemi: 24, para_birimi: "TRY", hafta_baslangici: 1 };
function depodan() {
  try {
    return { ...VARSAYILAN, ...JSON.parse(localStorage.getItem(DEPO) ?? "{}") };
  } catch {
    return { ...VARSAYILAN };
  }
}
export let tercih = depodan();

let saat, gunBicimi, ayBicimi, kisaBicim;
function bicimleriKur() {
  saat = saatBicimi(tercih);
  gunBicimi = new Intl.DateTimeFormat(tercih.bolge, { day: "numeric", month: "long", weekday: "long" });
  ayBicimi = new Intl.DateTimeFormat(tercih.bolge, { month: "long", year: "numeric" });
  kisaBicim = new Intl.DateTimeFormat(tercih.bolge, { day: "numeric", month: "short" });
  document.documentElement.lang = tercih.dil;
}
/** Verilen tercihlerle saat biçimi (Ayarlar önizlemesi de kullanır). */
export const saatBicimi = (p) =>
  new Intl.DateTimeFormat(p.bolge, { hour: "2-digit", minute: "2-digit", hourCycle: Number(p.saat_sistemi) === 12 ? "h12" : "h23" });
bicimleriKur();

export function tercihKaydet(yeni) {
  tercih = { ...VARSAYILAN, ...yeni };
  localStorage.setItem(DEPO, JSON.stringify(tercih));
  bicimleriKur();
}

/** Sunucudaki tercihleri okur ve yerel depoya yazar. { degisti, govde } ya da null (ulaşılamadı). */
export async function tercihleriYenile() {
  const r = await api("GET", "/agent/preferences");
  if (r.durum !== 200) return null;
  const degisti = JSON.stringify({ ...VARSAYILAN, ...r.govde.tercihler }) !== JSON.stringify(tercih);
  if (degisti) tercihKaydet(r.govde.tercihler);
  return { degisti, govde: r.govde };
}

// ───────────── Açılış ekranı ─────────────
// Pencere ilk verisini sunucudan alana kadar logo ve hareketli çubuk görünür: yarım dolu sayfa
// görünmez, veri gelmeden düğmelere basılmaz. Sayfanın açılışta yaptığı sunucu çağrıları bitince
// kalkar; 3 sn'yi geçerse "yavaş" yazar, en geç 10 sn'de kalkar (sayfa kendi hatasını gösterir).
// Ekran sayfanın içindedir (`#acilis`, ilk karede görünsün diye); sunucu çağrısı yapmayan sayfada yoktur.
const acilis = document.getElementById("acilis");
const acilisBekleyen = new Set();
let acilisSayfasi = false; // tercih okuması sayılmaz; sayfa betiği çalışınca true
let acilisZamanlayici = null;
function acilisiKaldir() {
  if (!acilis?.isConnected || acilis.classList.contains("kalkiyor")) return;
  acilis.classList.add("kalkiyor");
  setTimeout(() => acilis.remove(), 160);
}
function acilisCagrisi(p) {
  if (!acilis || !acilisSayfasi || acilis.classList.contains("kalkiyor")) return;
  acilisBekleyen.add(p);
  clearTimeout(acilisZamanlayici);
  p.finally(() => {
    acilisBekleyen.delete(p);
    // Zincirleme çağrılara (önce A, sonra B) kısa bir pay bırakılır.
    if (acilisBekleyen.size === 0) acilisZamanlayici = setTimeout(() => acilisBekleyen.size === 0 && acilisiKaldir(), 30);
  });
}

const sozluk = (metin) => (tercih.dil === "en" ? (EN[metin] ?? metin) : metin);

/** Çeviri: Türkçe kaynak metin → seçili dil. "{ad}" yer tutucuları değerlerle doldurulur. */
export function t(metin, degerler) {
  let s = tercih.dil === "en" ? (EN[metin] ?? metin) : metin;
  if (degerler) s = s.replace(/\{(\w+)\}/g, (_, k) => String(degerler[k] ?? ""));
  return s;
}

/** Sayfadaki sabit metinleri (metin düğümleri, placeholder, title, aria-label) seçili dile çevirir. */
export function cevir(kok = document.body) {
  if (tercih.dil === "tr") return;
  const yuru = document.createTreeWalker(kok, NodeFilter.SHOW_TEXT);
  for (let n = yuru.nextNode(); n; n = yuru.nextNode()) {
    const ham = n.nodeValue.trim();
    if (ham && EN[ham]) n.nodeValue = n.nodeValue.replace(ham, EN[ham]);
  }
  for (const e of kok.querySelectorAll("[placeholder],[title],[aria-label]")) {
    for (const a of ["placeholder", "title", "aria-label"]) {
      const v = e.getAttribute(a);
      if (v && EN[v]) e.setAttribute(a, EN[v]);
    }
  }
  if (EN[document.title]) {
    document.title = EN[document.title];
    invoke("baslik", { metin: document.title }).catch(() => {});
  }
}

/** Para tutarı, seçili bölge ve para birimiyle. */
export const paraMetni = (n, p = tercih) => new Intl.NumberFormat(p.bolge, { style: "currency", currency: p.para_birimi }).format(n);
/** Sayı (ondalıklı), seçili bölgeyle. */
export const sayiMetni = (n, basamak = 1) => n.toLocaleString(tercih.bolge, { maximumFractionDigits: basamak });
/** Haftanın günleri (kısa ad), haftanın ilk gününden başlayarak. */
export function haftaGunleri(p = tercih) {
  const f = new Intl.DateTimeFormat(p.bolge, { weekday: "short" });
  // 2026-11-01 Pazar.
  return Array.from({ length: 7 }, (_, i) => f.format(new Date(2026, 10, 1 + ((i + Number(p.hafta_baslangici)) % 7), 12)));
}
export const ayMetni = (ay) => ayBicimi.format(new Date(`${ay}-15T12:00:00`));
export const kisaTarihMetni = (d) => kisaBicim.format(new Date(d));

export const saatMetni = (iso) => saat.format(new Date(iso));
export const dakika = (a, b) => Math.round((new Date(b) - new Date(a)) / 60000);

export const ertele = () => invoke("ertele");
/** Sonucu tepsiye verip pencereyi kapatır. */
export const sonuc = (veri) => invoke("sonuc", { veri });

/** 3725 sn → "1 sa 2 dk". */
export function sure(sn) {
  const dk = Math.round(sn / 60);
  const sa = Math.floor(dk / 60);
  const [h, m] = tercih.dil === "en" ? ["h", "min"] : ["sa", "dk"];
  return sa ? `${sa} ${h} ${dk % 60} ${m}` : `${dk} ${m}`;
}

export const tarihMetni = (g) => gunBicimi.format(new Date(`${g}T12:00:00`));

/** Basit öğe oluşturucu: el("div", { class: "x" }, "metin", çocuk…). */
// Sabit metin çocukları ve placeholder/title/label öznitelikleri sözlükte varsa seçili dile çevrilir
// (yalnızca tam eşleşme; değişken içeren metinler çağıran tarafta t() ile çevrilir).
const CEVRILEN = new Set(["placeholder", "title", "label", "aria-label"]);
export function el(tag, attrs = {}, ...children) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k.startsWith("on")) e.addEventListener(k.slice(2), v);
    else if (v === true) e.setAttribute(k, "");
    else if (v !== false && v != null) e.setAttribute(k, CEVRILEN.has(k) ? sozluk(v) : v);
  }
  for (const c of children.flat()) if (c != null) e.append(typeof c === "string" ? sozluk(c) : c);
  return e;
}

/** ISO zaman damgasından yerel gün metni (ör. "3 Aralık Perşembe"). */
export const gunMetni = (iso) => gunBicimi.format(new Date(iso));

/** Yerel tarih (YYYY-AA-GG) ve saatten (SS:DD) ISO zaman damgası (yerel saat dilimiyle). */
export function yerelAn(tarih, saat) {
  const d = new Date(`${tarih}T${saat}:00`);
  const ofs = -d.getTimezoneOffset();
  const isaret = ofs >= 0 ? "+" : "-";
  const p = (n) => String(Math.floor(Math.abs(n))).padStart(2, "0");
  return `${tarih}T${saat}:00${isaret}${p(ofs / 60)}:${p(ofs % 60)}`;
}

/** Bugünün (ya da `gun` gün sonrasının) yerel tarihi, YYYY-AA-GG. */
export const bugunYerel = (gun = 0) => {
  const d = new Date();
  d.setDate(d.getDate() + gun);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

// ───────────── Ekler ─────────────
// Şartname: fotoğraflar yüklenmeden önce cihazda sıkıştırılır (uzun kenar en fazla 2560 piksel, JPEG
// %80) ve GPS bilgisi silinir; çekim zamanı korunur. JPEG yeniden kodlanınca bütün üst veri (konum
// dahil) düşer, çekim zamanı önceden okunup ayrıca gönderilir. Ekran görüntüsü yalnızca çalışanın
// kendi seçtiği dosyadır; sistem otomatik ekran görüntüsü almaz.

/** JPEG EXIF DateTimeOriginal (yerel saat) → ISO; yoksa null. */
export function exifCekim(b) {
  try {
    if (b[0] !== 0xff || b[1] !== 0xd8) return null;
    const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
    let o = 2;
    while (o + 4 < b.length) {
      if (b[o] !== 0xff) return null;
      const m = b[o + 1];
      const len = dv.getUint16(o + 2);
      if (m === 0xda) return null;
      if (m === 0xe1 && String.fromCharCode(...b.subarray(o + 4, o + 8)) === "Exif") {
        const t = o + 10;
        const le = b[t] === 0x49;
        const u16 = (p) => dv.getUint16(p, le);
        const u32 = (p) => dv.getUint32(p, le);
        const find = (ifd, tag) => {
          const n = u16(t + ifd);
          for (let i = 0; i < n; i++) if (u16(t + ifd + 2 + i * 12) === tag) return t + ifd + 2 + i * 12;
          return null;
        };
        const exif = find(u32(t + 4), 0x8769);
        if (exif === null) return null;
        const e = find(u32(exif + 8), 0x9003);
        if (e === null) return null;
        const s = String.fromCharCode(...b.subarray(t + u32(e + 8), t + u32(e + 8) + 19));
        const x = s.match(/^(\d{4}):(\d{2}):(\d{2}) (\d{2}):(\d{2}):(\d{2})$/);
        return x ? new Date(+x[1], +x[2] - 1, +x[3], +x[4], +x[5], +x[6]).toISOString() : null;
      }
      o += 2 + len;
    }
  } catch {
    /* bozuk EXIF: çekim zamanı yok */
  }
  return null;
}

/** JPEG'i en fazla 2560 piksele küçültüp %80 kaliteyle yeniden kodlar (üst veri ve konum düşer). */
async function yenidenKodla(dosya) {
  const img = await createImageBitmap(dosya, { imageOrientation: "from-image" });
  const k = Math.min(1, 2560 / Math.max(img.width, img.height));
  const c = document.createElement("canvas");
  c.width = Math.round(img.width * k);
  c.height = Math.round(img.height * k);
  c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
  const blob = await new Promise((r) => c.toBlob(r, "image/jpeg", 0.8));
  return new Uint8Array(await blob.arrayBuffer());
}

/** Dosyayı ajan üzerinden yükler; { durum, govde } döner. `sorgu`: "kayit_turu=…&kayit_id=…" ya da "…&tarih=…". */
export async function ekYukle(dosya, sorgu) {
  try {
    let bytes = new Uint8Array(await dosya.arrayBuffer());
    let ad = dosya.name;
    let q = sorgu;
    if (bytes[0] === 0xff && bytes[1] === 0xd8) {
      const cekim = exifCekim(bytes);
      if (cekim) q += `&cekim_zamani=${cekim}`;
      bytes = await yenidenKodla(dosya);
      if (!/\.jpe?g$/i.test(ad)) ad += ".jpg";
    }
    return await invoke("ek_yukle", bytes, { headers: { "x-sorgu": q, "x-dosya-adi": encodeURIComponent(ad) } });
  } catch (e) {
    return { durum: 0, govde: { hata: String(e) } };
  }
}

const KB = 1024;
const boyutMetni = (b) => (b < KB * KB ? `${Math.ceil(b / KB)} KB` : `${(b / KB / KB).toFixed(1)} MB`);

/** Bir kaydın ekleri ve "Dosya ekle" düğmesi (liste, geri çekme). */
export function ekBolumu(sorgu) {
  const liste = el("div", { class: "liste" });
  const hata = el("div", { class: "hata" });
  const secici = el("input", { type: "file", accept: ".jpg,.jpeg,.png,.heic,.pdf,.docx,.xlsx", hidden: true });
  const DURUM = { GERI_CEKILDI: "geri çekildi", KARANTINA: "karantinada" };

  async function yukle() {
    const r = await api("GET", `/agent/attachments?${sorgu}`);
    if (r.durum !== 200) return;
    liste.replaceChildren(
      ...r.govde.ekler.map((e) =>
        el("div", { class: "satir" },
          el("span", { class: "baslik" }, e.dosya_adi),
          el("span", { class: "sure" }, boyutMetni(e.boyut_bayt)),
          e.cekim_farki_uyarisi ? el("span", { class: "etiket uyari", title: "Çekim ve yükleme arasında 24 saatten fazla var" }, "eski fotoğraf?") : null,
          DURUM[e.durum] ? el("span", { class: "etiket" }, DURUM[e.durum]) : null,
          e.geri_cekilebilir
            ? el("button", { onclick: async () => {
                const g = await api("POST", `/agent/attachments/${e.id}/withdraw`);
                if (g.durum === 200) yukle(); else hata.textContent = g.govde?.hata ?? t("Geri çekilemedi.");
              } }, "Geri çek")
            : null)),
    );
  }

  secici.addEventListener("change", async () => {
    const dosya = secici.files[0];
    secici.value = "";
    if (!dosya) return;
    hata.textContent = t("{ad} yükleniyor…", { ad: dosya.name });
    const r = await ekYukle(dosya, sorgu);
    hata.textContent = r.durum === 201 ? "" : (r.govde?.hata ?? t("Dosya yüklenemedi."));
    yukle();
  });

  yukle();
  return el("div", { class: "ekler" },
    liste,
    el("div", { class: "satir" },
      el("button", { type: "button", onclick: () => secici.click() }, "Dosya ekle"),
      el("span", { class: "alt" }, "Fotoğrafta başka kişilerin görünmemesine dikkat et. Konum bilgisi silinir."),
      secici),
    hata);
}

// ───────────── Açılış ─────────────
// Sunucudaki tercihler en fazla 1 sn beklenir (yoksa son bilinenle açılır); sonra sayfanın sabit
// metinleri ve pencere başlığı seçili dile çevrilir. Pencereler bu modülü ilk iş içe aktarır.
if (acilis) {
  acilis.querySelector("p").textContent = t("Sunucuya bağlanılıyor…");
  setTimeout(() => {
    if (acilis.isConnected) acilis.querySelector("p").textContent = t("Sunucu yavaş yanıt veriyor…");
  }, 3000);
  setTimeout(acilisiKaldir, 10_000);
}
export const tercihHazir = tercihleriYenile();
await Promise.race([tercihHazir, new Promise((r) => setTimeout(r, 1000))]);
if (acilis) {
  acilisSayfasi = true;
  // Sayfa betiği bu modülden hemen sonra çalışır; 300 ms içinde hiç sunucu çağrısı yapmazsa ekran kalkar.
  setTimeout(() => acilisBekleyen.size === 0 && acilisZamanlayici === null && acilisiKaldir(), 300);
}
cevir();
