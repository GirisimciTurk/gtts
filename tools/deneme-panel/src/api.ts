import { useCallback, useEffect, useState } from "react";

/** Deneme CRM'inin panel uçları; panel /panel/ altında sunulduğu için adresler göreli. */
export interface Me {
  crm_personel_id: string;
  ad_soyad: string;
  roller: string[];
  /** crm_personel_id → ad soyad (deneme CRM'inin organizasyon dosyasından). */
  kisiler: Record<string, string>;
  /** Yöneticinin verdiği şifreyle giriyor: kendi şifresini Hesabım'dan belirlemeli. */
  sifre_gecici?: boolean;
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, { credentials: "same-origin", ...init });
  const text = await res.text();
  const body = text ? (JSON.parse(text) as unknown) : null;
  if (!res.ok) {
    const hata = (body as { hata?: string } | null)?.hata ?? res.statusText;
    throw new ApiError(res.status, hata);
  }
  return body as T;
}

export const getMe = () => request<Me>("ben");

export async function login(email: string, password: string): Promise<void> {
  await request("giris", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, password }),
  });
}

export async function logout(): Promise<void> {
  await request("cikis", { method: "POST" });
}

/** Şifreler deneme CRM'inde tutulur (gerçek CRM bağlanınca girişi o yapar); Zaman Servisine gitmez. */
const sifreIstegi = (yol: string, govde: unknown) =>
  request(yol, { method: "POST", headers: { "content-type": "application/json", "x-gtts-panel": "1" }, body: JSON.stringify(govde) });

/** Kişi kendi şifresini belirler. */
export const changeMyPassword = (mevcut: string, yeni: string) => sifreIstegi("sifre", { mevcut, yeni });

/** Yönetici kişiye geçici şifre verir (kişi Hesabım'dan değiştirir). */
export const setPersonPassword = (employeeId: string, sifre: string) => sifreIstegi("personel-sifre", { employee_id: employeeId, sifre });

/** Okunaklı rastgele şifre: karışabilen harfler (0/O, 1/l/I) yok. */
export function randomPassword(n = 10): string {
  const harfler = "abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const b = crypto.getRandomValues(new Uint8Array(n));
  return Array.from(b, (x) => harfler[x % harfler.length]).join("");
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
  const res = await fetch(`api/${path}`, { credentials: "same-origin" });
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { hata?: string } | null;
    throw new ApiError(res.status, body?.hata ?? res.statusText);
  }
  const ad = /filename="([^"]+)"/.exec(res.headers.get("content-disposition") ?? "")?.[1] ?? yedekAd;
  const url = URL.createObjectURL(await res.blob());
  const a = document.createElement("a");
  a.href = url;
  a.download = ad;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

export interface Loaded<T> {
  data: T | null;
  error: ApiError | null;
  loading: boolean;
  reload: () => void;
}

export function useApi<T>(path: string | null): Loaded<T> {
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
    api<T>(path)
      .then((data) => alive && setState({ data, error: null, loading: false }))
      .catch((e: unknown) => {
        if (!alive) return;
        if (e instanceof ApiError && e.status === 401 && e.message === "Oturum yok") window.location.reload();
        setState({ data: null, error: e instanceof ApiError ? e : new ApiError(0, String(e)), loading: false });
      });
    return () => {
      alive = false;
    };
  }, [path, tick]);
  const reload = useCallback(() => setTick((t) => t + 1), []);
  return { ...state, reload };
}
