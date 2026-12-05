/**
 * Kişiye özel şifreler (deneme CRM'i). Yönetici işe alırken ilk şifreyi verir ya da sonradan sıfırlar
 * (geçici); kişi panelde Hesabım'dan kendi şifresini belirler. Şifreler Zaman Servisine gitmez: gerçek
 * CRM bağlanınca girişi o yapar. 2026-12-05 kararı: ortak deneme şifresi kalktı; kişiye özel şifresi
 * olmayan giriş yapamaz, yöneticisinden ya da İK'dan geçici şifre ister (sunucuda kurtarma: src/sifre.ts).
 *
 * Dosya: DEV_DIR/sifreler.json (0600), personel numarası → scrypt özeti. Düz şifre yazılmaz. Dosyayı hem
 * çalışan deneme CRM'i hem kurtarma komutu yazar: her yazma önce diski yeniden okur (öbürünün değişikliği
 * ezilmesin), geçici dosyaya yazıp yerine taşır (yarım dosya okunmaz). Çalışan süreç dosyayı izler;
 * başka süreç bir kişinin şifresini değiştirince dinleyiciye haber verir (kişinin oturumları kapansın).
 */
import { randomBytes, scrypt as scryptCb, timingSafeEqual, type ScryptOptions } from "node:crypto";
import { readFileSync, renameSync, statSync, watchFile, writeFileSync } from "node:fs";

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

/** Okunaklı rastgele şifre (panelin randomPassword'üyle aynı alfabe: 0/O, 1/l/I yok). */
export function randomPassword(n = 12): string {
  const harfler = "abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  // 256, alfabe uzunluğunun katı değil: sapma olmasın diye sınırın üstündeki baytlar atılır.
  const sinir = 256 - (256 % harfler.length);
  let out = "";
  while (out.length < n) {
    for (const b of randomBytes(n * 2)) {
      if (b < sinir && out.length < n) out += harfler[b % harfler.length];
    }
  }
  return out;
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

/** Şifresi olmayan hesapta da aynı sürede yanıt verilsin diye karşılaştırılan sahte özet. */
let sahteOzet: Promise<string> | null = null;

export class Passwords {
  private entries = new Map<string, Entry>();
  /** Son okunan dosyanın imzası (mtime:boyut); değişmediyse yeniden okunmaz. */
  private seen = "";
  private saving = Promise.resolve();
  private readonly listeners: ((sub: string) => void)[] = [];

  constructor(private readonly path: string) {}

  async load(): Promise<void> {
    this.refresh();
  }

  /** Dosya değiştiyse yeniden okur; şifresi değişen kişiler için dinleyicileri çağırır. */
  refresh(): void {
    let imza: string;
    try {
      const st = statSync(this.path);
      imza = `${st.mtimeMs}:${st.size}`;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
      imza = "yok";
    }
    if (imza === this.seen) return;
    let yeni: Map<string, Entry>;
    try {
      yeni = imza === "yok" ? new Map() : new Map(Object.entries(JSON.parse(readFileSync(this.path, "utf8")) as Record<string, Entry>));
    } catch (e) {
      // Elle bozulan dosya girişleri durdurmasın: eski liste kalır, bir sonraki değişiklikte yeniden denenir.
      console.error(`${this.path} okunamadı:`, e instanceof Error ? e.message : e);
      return;
    }
    this.seen = imza;
    const eski = this.entries;
    this.entries = yeni;
    for (const sub of new Set([...eski.keys(), ...yeni.keys()])) {
      if (eski.get(sub)?.ozet !== yeni.get(sub)?.ozet) for (const f of this.listeners) f(sub);
    }
  }

  /** Başka bir süreç (kurtarma komutu) dosyayı değiştirince `onChange` şifresi değişen kişiyle çağrılır. */
  watch(onChange: (sub: string) => void): void {
    this.listeners.push(onChange);
    watchFile(this.path, { interval: 2000, persistent: false }, () => this.refresh());
  }

  has(sub: string): boolean {
    this.refresh();
    return this.entries.has(sub);
  }

  temporary(sub: string): boolean {
    this.refresh();
    return this.entries.get(sub)?.gecici ?? false;
  }

  /**
   * Kişinin şifresi bu mu. Kişiye özel şifresi yoksa null (giriş yapamaz); süre farkından şifresi olan
   * ve olmayan hesap ayırt edilmesin diye o durumda da bir özet hesaplanır.
   */
  async check(sub: string, given: string): Promise<boolean | null> {
    this.refresh();
    const e = this.entries.get(sub);
    if (!e) {
      sahteOzet ??= hash(randomBytes(16).toString("hex"));
      await verify(given, await sahteOzet);
      return null;
    }
    return verify(given, e.ozet);
  }

  async set(sub: string, pw: string, gecici: boolean): Promise<void> {
    const ozet = await hash(pw);
    // Sıralı yazılır; bir yazma hatası sonrakileri durdurmaz, çağırana iletilir. Kendi yazdığımız değişiklik
    // dinleyicilere bildirilmez: oturumları çağıran kapatır (kişi kendi şifresini değiştirince oturumu kalır).
    const write = this.saving
      .catch(() => {})
      .then(() => {
        this.refresh();
        this.entries.set(sub, { ozet, gecici, degisti: new Date().toISOString() });
        const tmp = `${this.path}.${process.pid}.tmp`;
        writeFileSync(tmp, JSON.stringify(Object.fromEntries(this.entries)), { mode: 0o600 });
        renameSync(tmp, this.path);
        const st = statSync(this.path);
        this.seen = `${st.mtimeMs}:${st.size}`;
      });
    this.saving = write;
    await write;
  }
}
