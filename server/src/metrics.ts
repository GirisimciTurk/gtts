/**
 * API hata oranı için süreç içi sayaç (şartname v2 → Operasyon → İzleme). Son 60 dakika, dakika
 * kovalarıyla tutulur; süreç yeniden başlayınca sıfırlanır. Birden çok sunucu örneğinde her örnek kendi
 * sayısını verir.
 */
const WINDOW_MIN = 60;

export class RequestStats {
  private readonly istek = new Array<number>(WINDOW_MIN).fill(0);
  private readonly hata = new Array<number>(WINDOW_MIN).fill(0);
  private readonly dakika = new Array<number>(WINDOW_MIN).fill(-1);

  constructor(private readonly now: () => number = Date.now) {}

  private slot(): number {
    const m = Math.floor(this.now() / 60_000);
    const i = m % WINDOW_MIN;
    if (this.dakika[i] !== m) {
      this.dakika[i] = m;
      this.istek[i] = 0;
      this.hata[i] = 0;
    }
    return i;
  }

  record(statusCode: number): void {
    const i = this.slot();
    this.istek[i]!++;
    if (statusCode >= 500) this.hata[i]!++;
  }

  /** Son 60 dakikanın toplamı. */
  snapshot(): { istek: number; sunucu_hatasi: number; hata_orani: number | null } {
    const m = Math.floor(this.now() / 60_000);
    let istek = 0;
    let hata = 0;
    for (let i = 0; i < WINDOW_MIN; i++) {
      if (this.dakika[i]! > m - WINDOW_MIN) {
        istek += this.istek[i]!;
        hata += this.hata[i]!;
      }
    }
    return { istek, sunucu_hatasi: hata, hata_orani: istek ? hata / istek : null };
  }
}
