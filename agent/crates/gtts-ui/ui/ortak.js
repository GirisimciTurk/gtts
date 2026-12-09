// Pencerelerin ortak yardımcıları. Sunucu çağrıları ajan servisi üzerinden yapılır (Rust: api komutu).
import { EN } from "./ceviri.js";
const { invoke } = window.__TAURI__.core;

export const pencereVerisi = () => invoke("pencere_verisi");
export const kapat = () => invoke("kapat");

/**
 * Sunucu çağrısı; { durum, govde } döner. SyncHUB servisine (ajan) ulaşılamazsa durum 0; ajan sunucuya
 * ulaşamazsa ya da çağrı ajanda kalırsa durum 502 ve govde.kod (CEVRIMDISI, OTURUM_BITTI …). Bu
 * durumlarda govde.hata kişinin anlayacağı metindir; ham teknik metin yalnızca hata kaydına gider.
 */
export function api(method, path, govde = null) {
  const p = invoke("api", { method, path, govde })
    .catch((e) => ({ durum: 0, govde: { hata: String(e) } }))
    .then((y) => {
      // Ajan servisine ulaşılamadı (0), sunucuya ulaşılamadı (502) ya da sunucu hatası: hata kaydına.
      if (y.durum === 0 || y.durum >= 500 || (y.durum === 400 && y.govde?.ayrinti)) {
        const yol = path.split("?")[0].replace(/[0-9a-f]{8}-[0-9a-f-]{27}/gi, ":id").replace(/\d{4}-\d{2}-\d{2}/g, ":tarih");
        hataBildir("UYARI", `sunucu çağrısı başarısız: ${method} ${yol}`, {
          durum: y.durum, kod: y.govde?.kod ?? null, hata: y.govde?.hata ?? null, ayrinti: y.govde?.ayrinti ?? null,
        });
      }
      return anlasilir(y, method);
    });
  acilisCagrisi(p);
  return p;
}

/** Ajanın bildirdiği bağlantı ve kimlik sorunları; metinler t() ile çevrilir. */
const KOD_METNI = {
  CEVRIMDISI: "Sunucuya ulaşılamadı; bağlantı gelince yeniden dene.",
  OTURUM_BITTI: "SyncHUB oturumun sona erdi; saatin yanındaki SyncHUB simgesinden yeniden giriş yap. Giriş seçeneği yoksa birazdan tarayıcıda giriş sayfası açılır.",
  CIHAZ_DEVRE_DISI: "Bu bilgisayar sistem yöneticisi tarafından devre dışı bırakıldı; SyncHUB kayıt yapmıyor. Yanlışlık varsa sistem yöneticisine başvur.",
  CIHAZ_SILINDI: "Bu bilgisayarın SyncHUB kaydı sistem yöneticisi tarafından silindi. Yanlışlık varsa sistem yöneticisine başvur.",
  CALISAN_KAYDI_KAPALI: "Çalışan kaydın kapatıldığı için SyncHUB bu bilgisayarda kayıt yapmıyor. Yanlışlık varsa İK'ya başvur.",
  REDDEDILDI: "Sunucu bu bilgisayarın isteğini kabul etmedi; sürerse Sorun bildir.",
  HESAP_KAPALI: "SyncHUB bu Windows hesabında kapalı; saatin yanındaki SyncHUB simgesine sağ tıklayıp \"Bu hesapta SyncHUB'ı aç\"ı seç.",
};
/** Gönderim (GET dışı) sunucuya ulaşamadıysa: gönderilen kaydedilmedi; ajan bu çağrıları kuyruğa almaz. */
const GONDERILEMEDI = "Sunucuya ulaşılamadı; gönderdiğin kaydedilmedi. Bağlantı gelince yeniden dene.";
let SERVIS_YOK = "SyncHUB servisine ulaşılamadı; bilgisayarı yeniden başlatmayı dene, sürerse sistem yöneticisine haber ver.";
/** Bilgisayar henüz kaydedilmedi (tepsi pencere verisinde bildirir): servis kayıt bitene kadar pencereye bağlanmaz. */
export function kayitBekleniyor() {
  SERVIS_YOK = "Bu bilgisayar henüz kaydedilmedi; önce tarayıcıda açılan SyncHUB sayfasından giriş yap.";
}
const kodMetni = (k) => (typeof k === "string" && Object.prototype.hasOwnProperty.call(KOD_METNI, k) ? KOD_METNI[k] : null);

/** Yanıtın hata metnini kişinin anlayacağı hâle getirir (bkz. api). */
function anlasilir(y, method = "POST") {
  const g = y.govde && typeof y.govde === "object" && !Array.isArray(y.govde) ? y.govde : {};
  if (y.durum === 0) return { durum: 0, govde: { hata: t(SERVIS_YOK) } };
  if (y.durum === 502 || (y.durum >= 400 && kodMetni(g.kod))) {
    // Bağlantı yoksa: okuma "yeniden dene", gönderim "kaydedilmedi" der (ajan gönderimleri kuyruğa almaz).
    const ozel = g.kod !== "CEVRIMDISI" ? kodMetni(g.kod) : null;
    const metin = ozel ?? (method === "GET" ? KOD_METNI.CEVRIMDISI : GONDERILEMEDI);
    return { durum: y.durum, govde: { kod: g.kod ?? null, hata: t(metin) } };
  }
  // Doğrulama hatası: ham ayrıntı (İngilizce, alan yolu) yalnızca hata kaydına gider (bkz. api); sunucu
  // genel "Geçersiz istek" dediyse kişiye ne yapacağı söylenir.
  if (y.durum === 400 && Array.isArray(g.ayrinti)) {
    const hata = !g.hata || g.hata === "Geçersiz istek" || g.hata === "Invalid request"
      ? t("Girdiğin bilgilerden biri geçersiz; alanları kontrol edip yeniden dene.")
      : g.hata;
    return { durum: 400, govde: { ...g, ayrinti: undefined, hata } };
  }
  return y;
}

/**
 * Hata yanıtının gösterilecek metni; sunucu metin vermediyse `varsayilan` (Türkçe kaynak, çevrilir).
 * Sunucu hatasında (5xx) neyin başarısız olduğu kaybolmasın: `varsayilan` + geçici sorun açıklaması.
 * Sunucunun İngilizce çerçeve iletisi (`message`) gösterilmez.
 */
export const hataMetni = (r, varsayilan) =>
  r?.durum >= 500 && r?.durum !== 502 && !r?.govde?.kod
    ? `${t(varsayilan)} ${t("Sunucuda geçici bir sorun var; biraz sonra yeniden dene.")}`
    : t(r?.govde?.hata ?? varsayilan); // sunucu kendi metnini seçili dilde verir; ajanın Türkçe metinleri burada çevrilir
/** Sunucuya ya da SyncHUB servisine ulaşılamadı (veri yenilenemedi; eldeki gösterilmeye devam eder). */
export const ulasilamadi = (r) => r?.durum === 0 || r?.durum === 502;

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

let saat, gunBicimi, ayBicimi, kisaBicim, yilliBicim;
function bicimleriKur() {
  saat = saatBicimi(tercih);
  gunBicimi = new Intl.DateTimeFormat(tercih.bolge, { day: "numeric", month: "long", weekday: "long" });
  ayBicimi = new Intl.DateTimeFormat(tercih.bolge, { month: "long", year: "numeric" });
  kisaBicim = new Intl.DateTimeFormat(tercih.bolge, { day: "numeric", month: "short" });
  yilliBicim = new Intl.DateTimeFormat(tercih.bolge, { day: "numeric", month: "long", year: "numeric" });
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
    const metin = n.nodeValue.trim();
    if (metin && EN[metin]) n.nodeValue = n.nodeValue.replace(metin, EN[metin]);
  }
  for (const e of kok.querySelectorAll("[placeholder],[title],[aria-label]")) {
    for (const a of ["placeholder", "title", "aria-label"]) {
      const v = e.getAttribute(a);
      if (v && EN[v]) e.setAttribute(a, EN[v]);
    }
  }
}

/**
 * Pencere başlığı sayfanın <title>'ından ("SyncHUB — Akşam raporu"), seçili dilde. Tepsinin verdiği
 * başlık yalnızca sayfa yüklenene kadar görünür; böylece başlık metni tek yerde (sayfada) durur.
 */
function basligiYaz() {
  const b = sozluk(document.title);
  document.title = b;
  invoke("baslik", { metin: b.includes("SyncHUB") ? b : `SyncHUB — ${b}` }).catch(() => {});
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
/** Yıllı tarih ("5 Aralık 2026"): yıl geçince de anlaşılsın diye kayıt tarihleri gibi eski olabilecek günler için. */
export const yilliTarihMetni = (d) => yilliBicim.format(new Date(d));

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
/** Kişinin ya da sunucunun yazdığı metin (görev adı, kişi adı): el() içinde sözlükten çevrilmeden kalır. */
export const ham = (s) => document.createTextNode(s ?? "");

// ───────────── Klavye ve kısa uyarı ─────────────
// Esc pencereyi kapatır; sayfa başka bir şey isterse escIslemi ile verir (mola: "Daha sonra", ana
// pencere: önce bildirim paneli). Yazılmış ama kaydedilmemiş bir metin varsa ilk Esc uyarır, 3 sn
// içinde ikinci Esc kapatır (taslağı saklanan alanlar `data-taslak` taşır, uyarı istemez).
let escIs = () => kapat();
export const escIslemi = (f) => (escIs = f);
let escUyarisi = 0;
addEventListener("keydown", (e) => {
  if (e.key !== "Escape" || e.defaultPrevented || e.isComposing) return;
  const yazilmis = [...document.querySelectorAll("textarea")].some(
    (a) => !a.disabled && !a.dataset.taslak && a.offsetParent !== null && a.value.trim() && a.value.trim() !== a.defaultValue.trim(),
  );
  if (yazilmis && Date.now() - escUyarisi > 3000) {
    escUyarisi = Date.now();
    ipucu(t("Yazdıkların kaybolacak; kapatmak için yeniden Esc'ye bas."));
    return;
  }
  e.preventDefault();
  escIs();
});

let ipucuKutusu = null;
let ipucuZamani = null;
/** Pencerenin altında birkaç saniye görünen kısa bilgi. */
export function ipucu(metin, ms = 3000) {
  ipucuKutusu ??= document.body.appendChild(el("div", { class: "ipucu", role: "status" }));
  ipucuKutusu.textContent = metin;
  ipucuKutusu.hidden = false;
  clearTimeout(ipucuZamani);
  ipucuZamani = setTimeout(() => (ipucuKutusu.hidden = true), ms);
}

// ───────────── Kendi işini düzenleme ─────────────
/**
 * Kendi açtığın işin adını değiştirir ya da işi iptal eder (PATCH /agent/tasks/{id}); yöneticinin
 * atadığı iş değiştirilemez (sunucu 403 döner). Satırın görünen içeriği gizlenir (işaret kutusu
 * DOM'da kalır), yerine düzenleme alanı gelir. Bitince alan kalkar ve `bitti` çağrılır:
 * { baslik } (ad değişti), { iptal: true } (iş iptal edildi) ya da null (vazgeçildi).
 */
export function isDuzenle(satir, gorev, bitti) {
  const gorunen = [...satir.children].filter((c) => !c.hidden);
  const giris = el("input", { type: "text", maxlength: "200", "aria-label": "İşin adı" });
  giris.value = gorev.baslik;
  const kaydet = el("button", { type: "button", class: "ana kucuk" }, "Kaydet");
  const iptal = el("button", { type: "button", class: "kucuk", title: "İş, iş listelerinden kalkar" }, "İşi iptal et");
  const vazgec = el("button", { type: "button", class: "kucuk" }, "Vazgeç");
  const hata = el("div", { class: "hata", role: "alert" });
  const alan = el("div", { class: "is-duzenle" }, giris, el("div", { class: "is-duzenle-dugmeler" }, kaydet, iptal, vazgec), hata);
  const kapa = (sonuc) => {
    alan.remove();
    for (const c of gorunen) c.hidden = false;
    satir.classList.remove("duzenleniyor");
    bitti(sonuc);
  };
  async function gonder(govde) {
    hata.textContent = "";
    for (const x of [giris, kaydet, iptal, vazgec]) x.disabled = true;
    const r = await api("PATCH", `/agent/tasks/${gorev.id}`, govde);
    for (const x of [giris, kaydet, iptal, vazgec]) x.disabled = false;
    if (r.durum >= 200 && r.durum < 300) return kapa(govde.iptal ? { iptal: true } : { baslik: govde.baslik });
    // Sunucu yöneticinin atadığı işe 403 döner. Ajanın yol süzgecinin 403'ü (PATCH'e izin vermeyen eski
    // ajan) başka bir şeydir: o metin olduğu gibi gösterilir.
    hata.textContent = r.durum === 403 && r.govde?.hata !== "Bu yol tepsiden çağrılamaz"
      ? t("Bu işi yöneticin atadı; adını ya da durumunu yalnızca o değiştirebilir.")
      : hataMetni(r, "İş değiştirilemedi.");
  }
  kaydet.addEventListener("click", () => {
    const baslik = giris.value.trim();
    if (!baslik) return (hata.textContent = t("İşin adını yaz."));
    if (baslik === gorev.baslik) return kapa(null);
    gonder({ baslik });
  });
  // İki adımlı onay (tarayıcı iletişim kutusu yok).
  iptal.addEventListener("click", () => {
    if (!iptal.dataset.emin) {
      iptal.dataset.emin = "1";
      iptal.textContent = t("Emin misin? İşi iptal et");
      return;
    }
    gonder({ iptal: true });
  });
  vazgec.addEventListener("click", () => kapa(null));
  giris.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      kaydet.click();
    } else if (e.key === "Escape") {
      // Pencere kapanmasın; yalnızca düzenleme kapanır.
      e.preventDefault();
      e.stopPropagation();
      kapa(null);
    }
  });
  for (const c of gorunen) c.hidden = true;
  satir.classList.add("duzenleniyor");
  satir.append(alan);
  giris.focus();
  giris.select();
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
  // Ajan boş ve 25 MB'tan büyük dosyayı reddeder; reddi "servise ulaşılamadı" sanılmasın diye önce burada.
  if (!dosya.size) return { durum: 400, govde: { hata: t("Dosya boş; başka bir dosya seç.") } };
  if (dosya.size > 25 * 1024 * 1024) return { durum: 413, govde: { hata: t("Dosya 25 MB'tan büyük olamaz; daha küçük bir dosya seç.") } };
  try {
    let bytes = new Uint8Array(await dosya.arrayBuffer());
    let ad = dosya.name;
    let q = sorgu;
    if (bytes[0] === 0xff && bytes[1] === 0xd8) {
      const cekim = exifCekim(bytes);
      if (cekim) q += `&cekim_zamani=${cekim}`;
      try {
        bytes = await yenidenKodla(dosya);
      } catch (e) {
        hataBildir("UYARI", "fotoğraf yeniden kodlanamadı", { hata: String(e) });
        return { durum: 400, govde: { hata: t("Fotoğraf okunamadı; başka bir dosya dene.") } };
      }
      if (!/\.jpe?g$/i.test(ad)) ad += ".jpg";
    }
    return anlasilir(await invoke("ek_yukle", bytes, { headers: { "x-sorgu": q, "x-dosya-adi": encodeURIComponent(ad) } }));
  } catch (e) {
    hataBildir("UYARI", "dosya yüklenemedi", { hata: String(e) });
    return anlasilir({ durum: 0, govde: { hata: String(e) } });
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
            ? el("button", { onclick: async (olay) => {
                const dugme = olay.currentTarget;
                dugme.disabled = true; // çift tık iki istek göndermesin
                const g = await api("POST", `/agent/attachments/${e.id}/withdraw`);
                if (g.durum === 200) yukle();
                else {
                  hata.textContent = hataMetni(g, "Geri çekilemedi.");
                  dugme.disabled = false;
                }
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
    hata.textContent = r.durum === 201 ? "" : hataMetni(r, "Dosya yüklenemedi.");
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
basligiYaz();
