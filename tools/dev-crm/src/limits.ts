/**
 * Hatalı giriş sınırı (deneme CRM'i): panel girişi, cihaz onayı ve şifre değiştirme ortak kullanır.
 * Hesap başına (personel numarası; bilinmeyen e-postada e-posta) ve IP başına sayılır. Eşiğe kadar
 * serbest; sonra bekleme süresi her hatada ikiye katlanır (üst sınıra kadar). Son hatadan bir saat
 * sonra sayaç sıfırlanır; başarılı giriş hesabın sayacını sıfırlar (IP'ninkini değil: geçerli bir
 * hesapla araya giriş yapıp başka hesapları denemek sınırı aşmasın).
 *
 * Sınır şifre denetlenmeden önce uygulanır: beklerken doğru şifre de reddedilir (doğruluğu sızmaz).
 */
import type http from "node:http";

interface Sayac {
  n: number;
  /** Bu ana kadar deneme yapılamaz (ms). */
  kadar: number;
  son: number;
}

export interface BackoffOptions {
  /** Bekleme başlamadan önceki hata sayısı. */
  serbest: number;
  ilkMs: number;
  enFazlaMs: number;
  /** Son hatadan bu kadar sonra sayaç unutulur. */
  unutMs?: number;
}

export class Backoff {
  private readonly m = new Map<string, Sayac>();
  constructor(private readonly o: BackoffOptions) {}

  /** Kalan bekleme (ms); 0 ise denenebilir. */
  kalan(anahtar: string, simdi = Date.now()): number {
    const s = this.m.get(anahtar);
    if (!s) return 0;
    if (simdi - s.son > (this.o.unutMs ?? 3_600_000) && s.kadar <= simdi) {
      this.m.delete(anahtar);
      return 0;
    }
    return Math.max(0, s.kadar - simdi);
  }

  hata(anahtar: string, simdi = Date.now()): void {
    const s = this.m.get(anahtar) ?? { n: 0, kadar: 0, son: simdi };
    if (simdi - s.son > (this.o.unutMs ?? 3_600_000)) s.n = 0;
    s.n++;
    s.son = simdi;
    if (s.n >= this.o.serbest) s.kadar = simdi + Math.min(this.o.ilkMs * 2 ** (s.n - this.o.serbest), this.o.enFazlaMs);
    this.m.set(anahtar, s);
  }

  basari(anahtar: string): void {
    this.m.delete(anahtar);
  }

  /** Unutulma süresi geçmiş sayaçları siler (bellek sınırsız büyümesin). */
  temizle(simdi = Date.now()): void {
    for (const [k, s] of this.m) if (simdi - s.son > (this.o.unutMs ?? 3_600_000) && s.kadar <= simdi) this.m.delete(k);
  }

  get boyut(): number {
    return this.m.size;
  }
}

export interface GirisSiniri {
  /** Beklenecek süre (sn); 0 ise denenebilir. */
  bekle(hesap: string, ip: string): number;
  /** Hatalı deneme; hesap null ise (ör. geçersiz cihaz kodu) yalnızca IP'ye sayılır. */
  hata(hesap: string | null, ip: string): void;
  basari(hesap: string): void;
}

/** Hesap başına 5, IP başına 20 serbest hata; bekleme 30 sn'den 15 dk'ya, IP'de 1 dk'dan 1 saate. */
export function girisSiniri(): GirisSiniri {
  const hesaplar = new Backoff({ serbest: 5, ilkMs: 30_000, enFazlaMs: 15 * 60_000 });
  const ipler = new Backoff({ serbest: 20, ilkMs: 60_000, enFazlaMs: 3_600_000 });
  setInterval(() => {
    hesaplar.temizle();
    ipler.temizle();
  }, 10 * 60_000).unref();
  return {
    bekle: (hesap, ip) => Math.ceil(Math.max(hesaplar.kalan(hesap.toLowerCase()), ipler.kalan(ip)) / 1000),
    hata: (hesap, ip) => {
      if (hesap !== null) hesaplar.hata(hesap.toLowerCase());
      ipler.hata(ip);
    },
    basari: (hesap) => hesaplar.basari(hesap.toLowerCase()),
  };
}

/** "Çok fazla hatalı deneme" metni: süre dakikaya (en az 1) yuvarlanır. */
export function beklemeMetni(sn: number): string {
  const ne = sn < 60 ? `${sn} saniye` : `${Math.ceil(sn / 60)} dakika`;
  return `Çok fazla hatalı deneme. ${ne} sonra yeniden dene.`;
}

/**
 * İsteği yapanın IP'si: Caddy'nin eklediği X-Forwarded-For'un son girdisi (Zaman Servisindeki
 * requestIp ile aynı kural), yoksa bağlantının adresi.
 */
export function istemciIp(req: http.IncomingMessage): string {
  const xff = req.headers["x-forwarded-for"];
  const son = (Array.isArray(xff) ? xff.at(-1) : xff)?.split(",").at(-1)?.trim();
  const ip = son || req.socket.remoteAddress || "bilinmiyor";
  return ip.replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/, "");
}
