import { PROCESSING_AGREEMENT_VERSION, type CompanyKind, type PendingInvite, type TeamChange, type TeamDetail, type TeamsResponse } from "@gtts/api";
import { useCallback, useEffect, useState } from "react";

/** Deneme CRM'inin panel uçları; panel /panel/ altında sunulduğu için adresler göreli. */
export interface CompanyState {
  /** Open company; null during the first run. */
  sirket_id: string | null;
  sirketler: { id: string; ad: string; tur: CompanyKind; yonetici: boolean; askida: boolean }[];
  davetler: PendingInvite[];
  /** May this account create a company or a personal space (SYNCHUB_ACIK_KAYIT). */
  sirket_kurulabilir: boolean;
  /** EKYP management account, opened from the EKYP admin panel: sees the list of all teams. */
  yonetim?: boolean;
}

/** Signed in with EKYP, but the account has no company in SyncHUB yet. */
export interface Setup extends CompanyState {
  kurulum: true;
  ad_soyad: string;
  eposta: string;
}

/** Company fields come only with the EKYP sign-in. */
export interface Me extends Partial<CompanyState> {
  crm_personel_id: string;
  ad_soyad: string;
  roller: string[];
  /** crm_personel_id → ad soyad (deneme CRM'inin organizasyon dosyasından). */
  kisiler: Record<string, string>;
  /** Yöneticinin verdiği şifreyle giriyor: kendi şifresini Hesabım'dan belirlemeli. */
  sifre_gecici?: boolean;
  /** How people sign in: "ekyp" = with the EKYP account (no passwords in SyncHUB), "sifre" = email + password. */
  giris?: "ekyp" | "sifre";
}

/**
 * Sign-in with the EKYP account: the gateway marks index.html with <meta name="gtts-giris" content="ekyp">,
 * so the app knows it before any session exists. Then there are no passwords anywhere in the panel.
 */
export function ekypGirisi(): boolean {
  return typeof document !== "undefined" && document.querySelector('meta[name="gtts-giris"]')?.getAttribute("content") === "ekyp";
}

/**
 * Starts the EKYP sign-in (relative to /panel/). `devam`: the panel itself signs in again, so the gateway
 * returns to the EKYP app it was opened from (web app or admin panel).
 */
export const EKYP_GIRIS_ADRESI = "sso/giris?devam=1";

const CIKTI = "gtts-ekyp-cikti";

/** The person signed out of SyncHUB on purpose: do not sign them straight back in with EKYP. */
export function signedOutOnPurpose(set?: boolean): boolean {
  try {
    if (set === true) sessionStorage.setItem(CIKTI, "1");
    if (set === false) sessionStorage.removeItem(CIKTI);
    return sessionStorage.getItem(CIKTI) === "1";
  } catch {
    return false;
  }
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export const ULASILAMADI = "Sunucuya ulaşılamadı, biraz sonra yeniden dene.";
/** Sunucunun genel hata metinleri (ayrıntı taşımaz): kullanıcıya "ulaşılamadı" olarak gösterilir. */
const GENEL_HATA = new Set(["Sunucu hatası", "Server error", "server_error", "Internal Server Error", "Bad Gateway", "Service Unavailable", "Gateway Timeout"]);
const GECERSIZ = new Set(["Geçersiz istek", "Invalid request"]);
/** Oturum kapanınca giriş ekranında gösterilecek neden (sayfa yenilenir). */
const CIKIS_NEDENI = "gtts-cikis-nedeni";

/**
 * Hata gövdesinden kullanıcıya gösterilecek metin. Gövde JSON olmayabilir (vekil hatası, HTML); 5xx ve
 * ağ hataları tek bir "ulaşılamadı" metnine, doğrulama hataları ilk ayrıntıya (alan yolu olmadan) çevrilir.
 */
export function hataMetni(status: number, body: unknown): string {
  const b = body && typeof body === "object" ? (body as { hata?: unknown; error?: unknown; ayrinti?: unknown }) : null;
  const hata = typeof b?.hata === "string" ? b.hata : typeof b?.error === "string" ? b.error : null;
  if (status === 0 || b?.error === "server_error" || (status >= 500 && (!hata || GENEL_HATA.has(hata)))) return ULASILAMADI;
  if (hata && GECERSIZ.has(hata) && Array.isArray(b?.ayrinti) && typeof b.ayrinti[0] === "string") {
    // "/gorevler/0/baslik Too small…" ya da "body must have…": baştaki alan yolu atılır.
    const ilk = (b.ayrinti[0] as string).replace(/^(\/\S*|body|querystring|params|headers)\s+/, "").trim();
    return ilk ? `${hata}: ${ilk}` : hata;
  }
  if (hata) return hata;
  return status === 401 ? "Oturum yok" : status === 403 ? "Bu işlem için yetkin yok" : status === 404 ? "Bulunamadı" : `İstek yapılamadı (${status})`;
}

/** Oturum düştü (çerez süresi doldu ya da hesap kapandı): nedeni saklayıp giriş ekranına döner. */
function oturumBitti(neden: string) {
  try {
    sessionStorage.setItem(CIKIS_NEDENI, neden === "Oturum yok" ? "Oturumun sona erdi; yeniden giriş yap." : neden);
  } catch {
    /* gizli sekme */
  }
  window.location.reload();
}

/** Giriş ekranında bir kez gösterilecek çıkış nedeni. */
export function cikisNedeni(): string | null {
  try {
    const n = sessionStorage.getItem(CIKIS_NEDENI);
    sessionStorage.removeItem(CIKIS_NEDENI);
    return n;
  } catch {
    return null;
  }
}

async function request<T>(path: string, init?: RequestInit, opts: { oturum?: boolean } = {}): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, { credentials: "same-origin", ...init });
  } catch {
    throw new ApiError(0, ULASILAMADI);
  }
  const text = await res.text().catch(() => "");
  let body: unknown = null;
  try {
    body = text ? (JSON.parse(text) as unknown) : null;
  } catch {
    body = null;
  }
  if (!res.ok) {
    const hata = new ApiError(res.status, hataMetni(res.status, body));
    // Oturum gerektiren her istekte 401: giriş ekranına (giriş isteğinin kendi 401'i hariç).
    if (res.status === 401 && opts.oturum !== false) oturumBitti(hata.message);
    throw hata;
  }
  if (text && body === null) throw new ApiError(res.status, ULASILAMADI);
  return body as T;
}

/** Oturumdaki kişi; 401'de giriş ekranı gösterilir (sayfa yenilenmez). */
export const getMe = () => request<Me | Setup>("ben", undefined, { oturum: false });

/** Giriş ve çıkış da panel başlığı ve JSON gövdeyle (başka sitenin formu tetikleyemesin). */
const PANEL = { "content-type": "application/json", "x-gtts-panel": "1" };

export async function login(email: string, password: string): Promise<void> {
  await request("giris", { method: "POST", headers: PANEL, body: JSON.stringify({ email, password }) }, { oturum: false });
}

export async function logout(): Promise<void> {
  await request("cikis", { method: "POST", headers: PANEL, body: "{}" }, { oturum: false });
}

const companyRequest = (action: string, body: unknown) => request(`sirket/${action}`, { method: "POST", headers: PANEL, body: JSON.stringify(body) });
export const openCompany = (sirket_id: string) => companyRequest("sec", { sirket_id });
/** A company is created with the version of the data processing agreement its founder accepted. */
export const createCompany = (tur: CompanyKind, ad?: string) =>
  companyRequest("kur", tur === "SIRKET" ? { tur, ad, sozlesme: PROCESSING_AGREEMENT_VERSION } : { tur });
export const answerInvite = (id: string, kabul: boolean) => companyRequest("davet", { id, kabul });

/** All teams (EKYP management account only); the gateway answers these itself. */
export const getTeams = () => request<TeamsResponse>("yonetim/ekipler");
export const getTeam = (id: string) => request<TeamDetail>(`yonetim/ekipler/${id}`);
export const changeTeam = (id: string, degisiklik: TeamChange) =>
  request<TeamDetail>(`yonetim/ekipler/${id}`, { method: "POST", headers: PANEL, body: JSON.stringify(degisiklik) });

/** Şifreler deneme CRM'inde tutulur (gerçek CRM bağlanınca girişi o yapar); Zaman Servisine gitmez. */
const sifreIstegi = (yol: string, govde: unknown) => request(yol, { method: "POST", headers: PANEL, body: JSON.stringify(govde) });

/** Kişi kendi şifresini belirler. */
export const changeMyPassword = (mevcut: string, yeni: string) => sifreIstegi("sifre", { mevcut, yeni });

/**
 * Yönetici kişiye geçici şifre verir (kişi Hesabım'dan değiştirir). Yetkiyi Zaman Servisi denetler ve
 * denetim kaydına yazar; personel numarası, kişinin CRM rollerinin bulunması için gönderilir.
 */
export const setPersonPassword = (employeeId: string, crmPersonelId: string, sifre: string) =>
  sifreIstegi("personel-sifre", { employee_id: employeeId, crm_personel_id: crmPersonelId, sifre });

/** Okunaklı rastgele şifre: karışabilen harfler (0/O, 1/l/I) yok. */
export function randomPassword(n = 10): string {
  const harfler = "abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const sinir = 256 - (256 % harfler.length);
  let out = "";
  while (out.length < n) {
    for (const x of crypto.getRandomValues(new Uint8Array(n * 2))) if (x < sinir && out.length < n) out += harfler[x % harfler.length];
  }
  return out;
}

/**
 * Hata kaydı (Sistem → Hatalar): panelin tarayıcıda yakaladığı hatalar Zaman Servisine gider. Sayfa başına
 * en fazla 20 ayrı hata; oturum yoksa (401) sessizce düşer.
 */
const bildirilenHatalar = new Set<string>();
export function reportError(duzey: "UYARI" | "HATA", mesaj: string, ayrinti: Record<string, unknown> = {}): void {
  const anahtar = `${duzey}|${mesaj}`;
  if (bildirilenHatalar.has(anahtar) || bildirilenHatalar.size >= 20) return;
  bildirilenHatalar.add(anahtar);
  const sayfa = window.location.hash.replace(/^#\/?/, "") || "ana sayfa";
  const hata = {
    duzey,
    bilesen: sayfa.slice(0, 200),
    mesaj: mesaj.slice(0, 2000) || "?",
    ayrinti: { ...ayrinti, tarayici: navigator.userAgent, ekran: `${window.innerWidth}x${window.innerHeight}` },
    zaman: new Date().toISOString(),
    adet: 1,
  };
  void fetch("api/me/errors", {
    method: "POST",
    credentials: "same-origin",
    headers: { "x-gtts-panel": "1", "content-type": "application/json" },
    body: JSON.stringify({ hatalar: [hata] }),
  }).catch(() => {});
}

/** Zaman Servisine GET (deneme CRM'i oturumdaki kişinin token'ıyla iletir). */
export const api = <T,>(path: string) => request<T>(`api/${path}`);

/** Zaman Servisine yazma isteği; deneme CRM'i `x-gtts-panel` başlığını ister. */
export const send = <T,>(method: "POST" | "PATCH" | "PUT" | "DELETE", path: string, body?: unknown) =>
  request<T>(`api/${path}`, {
    method,
    headers: { "x-gtts-panel": "1", ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

/** Zaman Servisinden dosya indirir (CSV, XLSX); adı yanıttaki content-disposition'dan alınır. */
export async function download(path: string, yedekAd: string): Promise<void> {
  let res: Response;
  try {
    res = await fetch(`api/${path}`, { credentials: "same-origin" });
  } catch {
    throw new ApiError(0, ULASILAMADI);
  }
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as unknown;
    const hata = new ApiError(res.status, hataMetni(res.status, body));
    if (res.status === 401) oturumBitti(hata.message);
    throw hata;
  }
  const ad = /filename="([^"]+)"/.exec(res.headers.get("content-disposition") ?? "")?.[1] ?? yedekAd;
  saveBlob(await res.blob(), ad);
}

/** Tarayıcıda üretilen dosyayı indirir (CSV dışa aktarma, geçici şifre listesi). */
export function saveBlob(blob: Blob, ad: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = ad;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/** Excel'in Türkçe sürümünde açılan CSV (UTF-8 BOM, `;`). */
export function csvBlob(satirlar: (string | number | null | undefined)[][]): Blob {
  const hucre = (v: string | number | null | undefined) => {
    const s = v === null || v === undefined ? "" : String(v);
    return /[;"\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return new Blob(["\uFEFF" + satirlar.map((s) => s.map(hucre).join(";")).join("\r\n") + "\r\n"], { type: "text/csv;charset=utf-8" });
}

export interface Loaded<T> {
  data: T | null;
  error: ApiError | null;
  loading: boolean;
  reload: () => void;
}

export const useApi = <T,>(path: string | null): Loaded<T> => useRequest<T>(path, api);

/** Loads `key` with `load`; `load` must be a stable function. */
export function useRequest<T>(path: string | null, load: (path: string) => Promise<T>): Loaded<T> {
  const [state, setState] = useState<{ data: T | null; error: ApiError | null; loading: boolean }>({
    data: null,
    error: null,
    loading: path !== null,
  });
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (path === null) return;
    let alive = true;
    setState((s) => ({ ...s, loading: true, error: null }));
    load(path)
      .then((data) => alive && setState({ data, error: null, loading: false }))
      .catch((e: unknown) => {
        if (!alive) return;
        setState({ data: null, error: e instanceof ApiError ? e : new ApiError(0, String(e)), loading: false });
      });
    return () => {
      alive = false;
    };
  }, [path, tick, load]);
  const reload = useCallback(() => setTick((t) => t + 1), []);
  return { ...state, reload };
}
