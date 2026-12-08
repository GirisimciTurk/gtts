/**
 * Döndürmeli yenileme token'ları. Her yenilemede eski token düşer, yenisi verilir. Yanıt ajana ulaşmazsa (ağ
 * kesintisi) ajan eski token'la yeniden dener: eski token, yerine verilen henüz hiç kullanılmadıysa pay süresi
 * boyunca geçer ve o kullanılmamış token iptal edilir. Yenisi bir kez kullanıldıysa eski token bir daha geçmez.
 */
export class Yenilemeler {
  /** Geçerli token → sub; diske yazılır. */
  readonly etkin = new Map<string, string>();
  private readonly onceki = new Map<string, { sub: string; yeni: string; bitis: number }>();

  constructor(
    private readonly uret: () => string,
    private readonly payMs = 15 * 60_000,
  ) {}

  ver(sub: string): string {
    const t = this.uret();
    this.etkin.set(t, sub);
    return t;
  }

  /** Eski token'ın yerine yenisini verir; geçmeyen token'da null. */
  dondur(eski: string, simdi = Date.now()): { sub: string; yeni: string } | null {
    for (const [t, o] of this.onceki) if (o.bitis <= simdi) this.onceki.delete(t);
    let sub = this.etkin.get(eski);
    if (sub !== undefined) {
      this.etkin.delete(eski);
    } else {
      const o = this.onceki.get(eski);
      if (!o || !this.etkin.has(o.yeni)) return null;
      this.etkin.delete(o.yeni);
      sub = o.sub;
    }
    const yeni = this.ver(sub);
    this.onceki.set(eski, { sub, yeni, bitis: simdi + this.payMs });
    return { sub, yeni };
  }

  /** Verilen token'ı iptal eder (çalışan ayrıldı). */
  iptal(t: string): void {
    this.etkin.delete(t);
  }
}
