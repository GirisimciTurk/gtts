/**
 * Kişiye özel şifreler (deneme CRM'i). Yönetici işe alırken ilk şifreyi verir ya da sonradan sıfırlar
 * (geçici); kişi panelde Hesabım'dan kendi şifresini belirler. Şifreler Zaman Servisine gitmez: gerçek
 * CRM bağlanınca girişi o yapar. Kişiye özel şifresi olmayan herkes ortak deneme şifresiyle girer.
 *
 * Dosya: DEV_DIR/sifreler.json (0600), personel numarası → scrypt özeti. Düz şifre yazılmaz.
 */
import { randomBytes, scrypt as scryptCb, timingSafeEqual, type ScryptOptions } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";

const scrypt = (pw: string, salt: Buffer, len: number, opts: ScryptOptions) =>
  new Promise<Buffer>((resolve, reject) => scryptCb(pw, salt, len, opts, (e, k) => (e ? reject(e) : resolve(k))));

const N = 16384;
const R = 8;
const P = 1;
const LEN = 32;

export const MIN_LENGTH = 8;
export const MAX_LENGTH = 128;

interface Entry {
  /** scrypt$N$r$p$tuz$özet (base64url) */
  ozet: string;
  /** Yöneticinin verdiği şifre: kişi kendi şifresini belirleyene kadar true. */
  gecici: boolean;
  degisti: string;
}

/** Şifre kuralı; uygunsa null, değilse hata metni. */
export function passwordProblem(pw: unknown): string | null {
  if (typeof pw !== "string") return "Şifre gerekli";
  if (pw.length < MIN_LENGTH) return `Şifre en az ${MIN_LENGTH} karakter olmalı`;
  if (pw.length > MAX_LENGTH) return `Şifre en fazla ${MAX_LENGTH} karakter olabilir`;
  if (pw.trim() !== pw) return "Şifre boşlukla başlayıp bitemez";
  return null;
}

async function hash(pw: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await scrypt(pw, salt, LEN, { N, r: R, p: P });
  return `scrypt$${N}$${R}$${P}$${salt.toString("base64url")}$${key.toString("base64url")}`;
}

async function verify(pw: string, stored: string): Promise<boolean> {
  const [alg, n, r, p, salt, key] = stored.split("$");
  if (alg !== "scrypt" || !salt || !key) return false;
  const want = Buffer.from(key, "base64url");
  const got = await scrypt(pw, Buffer.from(salt, "base64url"), want.length, { N: Number(n), r: Number(r), p: Number(p) });
  return timingSafeEqual(got, want);
}

export class Passwords {
  private entries = new Map<string, Entry>();
  private saving = Promise.resolve();

  constructor(private readonly path: string) {}

  async load(): Promise<void> {
    if (!existsSync(this.path)) return;
    for (const [sub, e] of Object.entries(JSON.parse(await readFile(this.path, "utf8")) as Record<string, Entry>)) this.entries.set(sub, e);
  }

  has(sub: string): boolean {
    return this.entries.has(sub);
  }

  temporary(sub: string): boolean {
    return this.entries.get(sub)?.gecici ?? false;
  }

  /** Kişiye özel şifresi varsa onunla, yoksa null (ortak şifre denetlenir). */
  async check(sub: string, given: string): Promise<boolean | null> {
    const e = this.entries.get(sub);
    return e ? verify(given, e.ozet) : null;
  }

  async set(sub: string, pw: string, gecici: boolean): Promise<void> {
    this.entries.set(sub, { ozet: await hash(pw), gecici, degisti: new Date().toISOString() });
    const body = JSON.stringify(Object.fromEntries(this.entries));
    // Sıralı yazılır; bir yazma hatası sonrakileri durdurmaz, çağırana iletilir.
    const write = this.saving.catch(() => {}).then(() => writeFile(this.path, body, { mode: 0o600 }));
    this.saving = write;
    await write;
  }
}
