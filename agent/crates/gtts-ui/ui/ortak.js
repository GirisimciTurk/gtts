// Pencerelerin ortak yardımcıları. Sunucu çağrıları ajan servisi üzerinden yapılır (Rust: api komutu).
const { invoke } = window.__TAURI__.core;

export const pencereVerisi = () => invoke("pencere_verisi");
export const kapat = () => invoke("kapat");

/** Sunucu çağrısı; { durum, govde } döner. Ağ ya da servis hatasında durum 0. */
export async function api(method, path, govde = null) {
  try {
    return await invoke("api", { method, path, govde });
  } catch (e) {
    return { durum: 0, govde: { hata: String(e) } };
  }
}

const saat = new Intl.DateTimeFormat("tr-TR", { hour: "2-digit", minute: "2-digit" });
export const saatMetni = (iso) => saat.format(new Date(iso));
export const dakika = (a, b) => Math.round((new Date(b) - new Date(a)) / 60000);

export const ertele = () => invoke("ertele");
/** Sonucu tepsiye verip pencereyi kapatır. */
export const sonuc = (veri) => invoke("sonuc", { veri });

/** 3725 sn → "1 sa 2 dk". */
export function sure(sn) {
  const dk = Math.round(sn / 60);
  const sa = Math.floor(dk / 60);
  return sa ? `${sa} sa ${dk % 60} dk` : `${dk} dk`;
}

export const tarihMetni = (t) =>
  new Intl.DateTimeFormat("tr-TR", { day: "numeric", month: "long", weekday: "long" }).format(new Date(`${t}T12:00:00`));

/** Basit öğe oluşturucu: el("div", { class: "x" }, "metin", çocuk…). */
export function el(tag, attrs = {}, ...children) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k.startsWith("on")) e.addEventListener(k.slice(2), v);
    else if (v === true) e.setAttribute(k, "");
    else if (v !== false && v != null) e.setAttribute(k, v);
  }
  for (const c of children.flat()) if (c != null) e.append(c);
  return e;
}

/** ISO zaman damgasından yerel gün metni (ör. "3 Aralık Perşembe"). */
export const gunMetni = (iso) =>
  new Intl.DateTimeFormat("tr-TR", { day: "numeric", month: "long", weekday: "long" }).format(new Date(iso));

/** Yerel tarih (YYYY-AA-GG) ve saatten (SS:DD) ISO zaman damgası (yerel saat dilimiyle). */
export function yerelAn(tarih, saat) {
  const d = new Date(`${tarih}T${saat}:00`);
  const ofs = -d.getTimezoneOffset();
  const isaret = ofs >= 0 ? "+" : "-";
  const p = (n) => String(Math.floor(Math.abs(n))).padStart(2, "0");
  return `${tarih}T${saat}:00${isaret}${p(ofs / 60)}:${p(ofs % 60)}`;
}

export const bugunYerel = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};
