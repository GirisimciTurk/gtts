/**
 * Çalışanın en son bildirilen ağ geçidi (yalnızca bellekte; diske yazılmaz, sunucu yeniden başlayınca
 * ajanın bir sonraki gönderiminde dolar). Paneldeki "Şu an bağlı olduğum ağı ekle" yalnızca isteyen kişinin
 * kendi kaydını okur. Birden çok sunucu örneğinde her örnek kendi gördüğünü bilir.
 */
const sonAg = new Map<string, { mac: string; zaman: Date }>();

export function rememberNetwork(employeeId: string, mac: string, zaman: Date): void {
  sonAg.set(employeeId, { mac: mac.toLowerCase(), zaman });
}

/** `enEski`ten yeni bir bildirim varsa adres. */
export function currentNetwork(employeeId: string, enEski: Date): { mac: string; zaman: Date } | null {
  const s = sonAg.get(employeeId);
  return s && s.zaman >= enEski ? s : null;
}
