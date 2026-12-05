/**
 * Promise.all gibi, ama aynı anda en fazla `limit` iş: tek bir istek (ör. bir ayın 31 günü) veritabanı
 * havuzunu (10 bağlantı) doldurup başka istekleri bekletmesin. Sonuç sırası girdi sırasıdır. Bir iş hata
 * verirse yenisi başlatılmaz ve ilk hata döner.
 */
export async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let sira = 0;
  let hata = false;
  const isci = async () => {
    while (!hata && sira < items.length) {
      const i = sira++;
      try {
        out[i] = await fn(items[i]!, i);
      } catch (err) {
        hata = true;
        throw err;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, isci));
  return out;
}
