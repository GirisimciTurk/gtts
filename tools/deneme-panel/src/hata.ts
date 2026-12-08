const EKLENTI = /(?:chrome|moz|safari-web)-extension:\/\//;

/**
 * Hata tarayıcı eklentisinden mi geliyor: dosyası ya da yığınının bütün kareleri bir eklentinin adresinde. Eklentiler
 * sayfaya kendi betiklerini koyar; onların hataları paneli ilgilendirmez, hata kaydına gitmez.
 */
export function eklentiHatasi(dosya: string | undefined, yigin: string | undefined): boolean {
  if (dosya && EKLENTI.test(dosya)) return true;
  const kareler = (yigin ?? "").split("\n").filter((s) => /^\s*at\s|@/.test(s));
  return kareler.length > 0 && kareler.every((s) => EKLENTI.test(s));
}
