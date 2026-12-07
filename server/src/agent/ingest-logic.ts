import { CLOCK_SKEW_THRESHOLD_MS, type AgentEventType } from "@gtts/api";

/** Mola penceresi eşiği: 15 dakikadan uzun boşta kalma ya da kilit (departman bazında değişebilir). */
export const IDLE_CLASSIFY_THRESHOLD_MS = 15 * 60 * 1000;

/**
 * Bir olay, gönderiminden bu kadar önce üretildiyse çevrimdışı kuyruktan gelmiş sayılır.
 * HEARTBEAT 5 dakikada bir gittiği için iki aralık (10 dk) seçildi.
 */
export const DELAYED_THRESHOLD_MS = 10 * 60 * 1000;

/** Gönderim anındaki cihaz saati ile sunucu saati arasındaki fark eşiği aşıyor mu. */
export function hasClockSkew(gonderimZamani: Date, sunucuZamani: Date): boolean {
  return Math.abs(sunucuZamani.getTime() - gonderimZamani.getTime()) > CLOCK_SKEW_THRESHOLD_MS;
}

/**
 * Olayın gerçek zamanı, bilgisayar saatinden bağımsız: olay ile gönderim aynı ajan çalışmasının açılış
 * sayacını taşıyorsa `sunucu zamanı − (gönderim sayacı − olay sayacı)`. Hesaplanamazsa null.
 */
export function trustedTime(
  olay: { calisma: string; ms: number } | undefined,
  gonderim: { calisma: string; ms: number } | undefined,
  sunucuZamani: Date,
): Date | null {
  if (!olay || !gonderim || olay.calisma !== gonderim.calisma || olay.ms > gonderim.ms) return null;
  return new Date(sunucuZamani.getTime() - (gonderim.ms - olay.ms));
}

/**
 * Kaydedilecek zaman: gerçek zaman biliniyor ve bildirilen zamandan saat sapması eşiğinden fazla uzaksa
 * (saat geri ya da ileri alınmış) gerçek zaman; bildirilen zaman ayrıca saklanır.
 */
export function eventTime(bildirilen: Date, guvenilir: Date | null): { zaman: Date; bildirilen: Date | null } {
  if (guvenilir && Math.abs(guvenilir.getTime() - bildirilen.getTime()) > CLOCK_SKEW_THRESHOLD_MS) {
    return { zaman: guvenilir, bildirilen };
  }
  return { zaman: bildirilen, bildirilen: null };
}

/** Olay, gönderimden belirgin biçimde önce üretilmiş mi (çevrimdışı kuyruk). */
export function isDelayed(cihazZamani: Date, gonderimZamani: Date): boolean {
  return gonderimZamani.getTime() - cihazZamani.getTime() > DELAYED_THRESHOLD_MS;
}

/** Ofis doğrulaması: ağ geçidi MAC adresi ofisin kayıtlı adreslerinden biri mi. */
export function matchesOfficeNetwork(mac: string | undefined, officeMacs: readonly string[] | null): boolean | null {
  if (!mac || !officeMacs || officeMacs.length === 0) return null;
  const normalized = mac.toLowerCase();
  return officeMacs.some((m) => m.toLowerCase() === normalized);
}

export interface TimedEvent {
  tip: AgentEventType;
  zaman: Date;
}

export interface Interval {
  baslangic: Date;
  bitis: Date;
}

const OPENS: Partial<Record<AgentEventType, AgentEventType>> = {
  IDLE_START: "IDLE_END",
  LOCK: "UNLOCK",
};

/**
 * Boşta kalma (IDLE_START→IDLE_END) ve kilit (LOCK→UNLOCK) aralıklarından eşiği aşanları döndürür.
 * `oncekiAcik`, önceki gönderimlerde başlayıp henüz kapanmamış aralığın başlangıç olayıdır.
 * İç içe geçen aralıklar (boşta iken kilitlenme) en dıştaki tek aralık olarak birleştirilir.
 */
export function classifiableIntervals(
  events: readonly TimedEvent[],
  oncekiAcik: TimedEvent | null = null,
  esikMs: number = IDLE_CLASSIFY_THRESHOLD_MS,
): Interval[] {
  const sorted = [...events].sort((a, b) => a.zaman.getTime() - b.zaman.getTime());
  const result: Interval[] = [];
  let open: TimedEvent | null = oncekiAcik;

  for (const ev of sorted) {
    if (OPENS[ev.tip]) {
      // Zaten açık bir aralık varsa (ör. boşta iken kilit) en erken başlangıç korunur.
      open ??= ev;
      continue;
    }
    if (open && (ev.tip === "IDLE_END" || ev.tip === "UNLOCK")) {
      const sure = ev.zaman.getTime() - open.zaman.getTime();
      if (sure > esikMs) result.push({ baslangic: open.zaman, bitis: ev.zaman });
      open = null;
    }
  }
  return result;
}

/** Aralık, kayıtlı bir toplantıyla çakışıyor mu (çakışıyorsa mola penceresi açılmaz). */
export function overlapsAny(interval: Interval, meetings: readonly Interval[]): boolean {
  return meetings.some((m) => m.baslangic < interval.bitis && interval.baslangic < m.bitis);
}
