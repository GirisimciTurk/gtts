/**
 * Ham ajan olaylarından aktif aralıkları, geliş ve çıkışı çıkarır.
 * Şartname v2 → Zaman hesaplama kuralları → Gün sınırı; Masaüstü ajanı → Toplanan olaylar.
 */
import type { AgentEventType } from "@gtts/api";
import { clip, intersect, totalMs, union, type Interval } from "./intervals.js";

/** HEARTBEAT aktifken 5 dakikada bir gelir; üç tanesi kaçarsa cihaz kapanmış sayılır. */
export const HEARTBEAT_GAP_MS = 15 * 60 * 1000;
/** Bundan kısa boşta kalma ya da kilit aktif sürenin içinde kalır. */
export const SHORT_BREAK_MS = 15 * 60 * 1000;
/** Geliş kuralı: olaydan sonraki 10 dakikada en az 2 dakika aktiflik. */
export const ARRIVAL_WINDOW_MS = 10 * 60 * 1000;
export const ARRIVAL_MIN_ACTIVE_MS = 2 * 60 * 1000;
/**
 * Gün sınırını (yerel 05:00) aşan çalışma kümesinin sınırın bir yanında en fazla bu kadar kalan kısmı
 * öbür yandaki güne katılır: 05:20'de biten gece çalışması önceki güne, 03:00'te başlayan gün sonraki güne.
 */
export const CARRYOVER_MAX_MS = 2 * 60 * 60 * 1000;
/**
 * Bir iş gününün etkin sınırları nominal pencereden en fazla CARRYOVER_MAX_MS kayar; sınırı bulmak için
 * pencerenin iki yanında bu kadar daha olay okunur ve bu aralıktaki değişiklik komşu günü de yeniden hesaplatır.
 */
export const BOUNDARY_REACH_MS = CARRYOVER_MAX_MS + SHORT_BREAK_MS;

export interface RawEvent {
  deviceId: string;
  tip: AgentEventType;
  zaman: Date;
  officeId: number | null;
}

/**
 * Aktif aralığın nasıl bittiği:
 * KAPANIS: LOCK, LOGOFF, SLEEP ya da IDLE_START (son girdi anı) ile kapandı.
 * TAHMINI: HEARTBEAT kesildi ya da AGENT_STOP geldi; bitiş son görülen olaydır.
 * DEVAM: hesaplama anında hâlâ sürüyor.
 */
export type RunEnd = "KAPANIS" | "TAHMINI" | "DEVAM";

export interface ActiveRun extends Interval {
  deviceId: string;
  officeId: number | null;
  son: RunEnd;
  /** KAPANIS ise kapatan olay. */
  kapatan?: AgentEventType;
}

const ACTIVATING = new Set<AgentEventType>(["LOGON", "UNLOCK", "WAKE", "IDLE_END"]);
const DEACTIVATING = new Set<AgentEventType>(["LOCK", "LOGOFF", "SLEEP", "IDLE_START"]);

/**
 * Tek bir cihazın olay akışını aktif aralıklara çevirir. `asOf` sonrasındaki olaylar yok sayılır.
 * Bilinen bir açılış olayı olmadan gelen HEARTBEAT de aktifliği başlatır (açılış olayı kaybolmuş olabilir).
 */
export function deviceRuns(events: readonly RawEvent[], asOf: Date): ActiveRun[] {
  const sorted = events
    .filter((e) => e.zaman <= asOf)
    .sort((a, b) => a.zaman.getTime() - b.zaman.getTime());
  const runs: ActiveRun[] = [];
  let open: { baslangic: Date; sonGorulen: Date; deviceId: string; officeId: number | null } | null = null;

  const close = (bitis: Date, son: RunEnd, kapatan?: AgentEventType) => {
    if (!open) return;
    if (bitis > open.baslangic) {
      runs.push({ baslangic: open.baslangic, bitis, deviceId: open.deviceId, officeId: open.officeId, son, ...(kapatan ? { kapatan } : {}) });
    }
    open = null;
  };

  for (const e of sorted) {
    // Uzun sessizlik: cihaz kapanmış ya da ajan durmuş; aralık son görülen olayda biter.
    if (open && e.zaman.getTime() - open.sonGorulen.getTime() > HEARTBEAT_GAP_MS) {
      close(open.sonGorulen, "TAHMINI");
    }
    if (ACTIVATING.has(e.tip) || e.tip === "HEARTBEAT") {
      if (open) open.sonGorulen = e.zaman;
      else open = { baslangic: e.zaman, sonGorulen: e.zaman, deviceId: e.deviceId, officeId: e.officeId };
    } else if (DEACTIVATING.has(e.tip)) {
      close(e.zaman, "KAPANIS", e.tip);
    } else if (e.tip === "AGENT_STOP") {
      close(e.zaman, "TAHMINI");
    }
  }
  if (open) {
    const o: { sonGorulen: Date } = open;
    if (asOf.getTime() - o.sonGorulen.getTime() > HEARTBEAT_GAP_MS) close(o.sonGorulen, "TAHMINI");
    else close(asOf, "DEVAM");
  }
  return runs;
}

/** Bütün cihazların aktif aralıkları, cihaz cihaz hesaplanır. */
export function allRuns(events: readonly RawEvent[], asOf: Date): ActiveRun[] {
  const byDevice = new Map<string, RawEvent[]>();
  for (const e of events) {
    const list = byDevice.get(e.deviceId) ?? [];
    list.push(e);
    byDevice.set(e.deviceId, list);
  }
  return [...byDevice.values()].flatMap((list) => deviceRuns(list, asOf));
}

/** Sıralı ve birleşik aralıkları, aralarında 15 dakikadan kısa boşluk olanlar bir arada, kümelere ayırır. */
function toClusters(merged: readonly Interval[]): Interval[][] {
  const clusters: Interval[][] = [];
  for (const m of merged) {
    const current = clusters[clusters.length - 1];
    const last = current?.[current.length - 1];
    if (current && last && m.baslangic.getTime() - last.bitis.getTime() <= SHORT_BREAK_MS) current.push(m);
    else clusters.push([m]);
  }
  return clusters;
}

/**
 * İki iş günü arasındaki etkin sınır. Nominal sınır (yerel 05:00) bir çalışma kümesinin ortasına
 * düşerse küme bölünmez:
 * - Sınırdan sonraki kısım en fazla 2 saatse ve önceki kısımdan uzun değilse küme önceki güne yazılır
 *   (gece 22:00–05:20 çalışması ertesi günün 05:00 gelişi olmaz): sınır kümenin sonudur.
 * - Sınırdan önceki kısım en fazla 2 saatse ve sonraki kısımdan kısaysa küme sonraki güne yazılır
 *   (03:00'te başlayıp 10:00'a süren gün): sınır kümenin başıdır.
 * - Kümenin iki yanı da 2 saatten uzunsa sınır yerinde kalır, küme iki güne bölünür.
 * Komşu iki gün aynı olaylardan aynı sınırı bulur; süre iki güne birden yazılmaz.
 */
export function dayBoundary(runs: readonly ActiveRun[], sinir: Date): Date {
  const t = sinir.getTime();
  for (const c of toClusters(union(runs))) {
    const start = c[0]!.baslangic.getTime();
    const end = c[c.length - 1]!.bitis.getTime();
    if (start >= t || end <= t) continue;
    const once = t - start;
    const sonra = end - t;
    if (sonra <= CARRYOVER_MAX_MS && sonra <= once) return new Date(end);
    if (once <= CARRYOVER_MAX_MS && once < sonra) return new Date(start);
    return sinir;
  }
  return sinir;
}

/** İş günü penceresinin, sınırı aşan çalışma kümelerine göre kaydırılmış hâli (bkz. dayBoundary). */
export function effectiveWindow(runs: readonly ActiveRun[], window: Interval): Interval {
  return { baslangic: dayBoundary(runs, window.baslangic), bitis: dayBoundary(runs, window.bitis) };
}

export interface WorkDay {
  /** Geliş: ilk gerçek çalışma kümesinin başı. */
  gelis: Date;
  /** Çıkış: son gerçek çalışma kümesinin sonu (son girdi anı). */
  cikis: Date;
  /** Çıkış, kapanış olayı olmadan (HEARTBEAT kesintisi, AGENT_STOP) belirlendi. */
  tahminiCikis: boolean;
  /** Gün hâlâ sürüyor (hesaplama anında aktif). */
  devamEdiyor: boolean;
  /** Bilgisayar başında geçen aktif süre: kısa aralar dahil, sahte uyanmalar hariç. */
  aktif: Interval[];
  /** Gelişin yapıldığı cihazın ofisi. */
  gelisOfisi: number | null;
}

/**
 * Bir iş günü penceresindeki aktif aralıklardan geliş ve çıkışı bulur. Pencere, sınırı aşan
 * çalışmaya göre kaydırılmış etkin penceredir (effectiveWindow).
 *
 * Aralarında 15 dakikadan kısa boşluk olan aktif aralıklar bir küme oluşturur. Kümenin ilk
 * 10 dakikasında en az 2 dakika aktiflik yoksa küme sahte uyanma sayılır ve atılır (gece
 * kendiliğinden uyanan bilgisayar). Geliş ilk gerçek kümenin başı, çıkış son gerçek kümenin
 * sonudur. Çıkış böylece son girdi anına denk gelir: kilitleyip giden için LOCK, bilgisayarı
 * boşta bırakıp giden için IDLE_START.
 */
export function workDay(runs: readonly ActiveRun[], window: Interval): WorkDay | null {
  const inWindow = runs
    .flatMap((r) => {
      const c = intersect(r, window);
      // Pencere sonunda kesilen aralık sonraki güne sürer: bu günün çıkışı "sürüyor" sayılmaz.
      return c ? [{ ...r, ...c, kesildi: c.bitis < r.bitis }] : [];
    })
    .sort((a, b) => a.baslangic.getTime() - b.baslangic.getTime());
  const merged = union(inWindow);
  if (merged.length === 0) return null;

  // Kısa aralarla ayrılan aktif aralıkları kümelere ayır.
  const clusters = toClusters(merged);

  const real = clusters.filter((c) => {
    const start = c[0]!.baslangic;
    const probe = { baslangic: start, bitis: new Date(start.getTime() + ARRIVAL_WINDOW_MS) };
    return totalMs(clip(c, probe)) >= ARRIVAL_MIN_ACTIVE_MS;
  });
  if (real.length === 0) return null;

  const gelis = real[0]![0]!.baslangic;
  const lastCluster = real[real.length - 1]!;
  const cikis = lastCluster[lastCluster.length - 1]!.bitis;

  // Kümelerin içindeki kısa aralar aktif sayılır.
  const aktif = real.map((c) => ({ baslangic: c[0]!.baslangic, bitis: c[c.length - 1]!.bitis }));

  // Çıkışı belirleyen cihaz aralıkları (birden çok cihaz aynı anda bitebilir).
  const ending = inWindow.filter((r) => r.bitis.getTime() === cikis.getTime());
  const devamEdiyor = ending.some((r) => r.son === "DEVAM" && !r.kesildi && r.bitis.getTime() !== window.bitis.getTime());
  const tahminiCikis = !devamEdiyor && ending.length > 0 && ending.every((r) => r.son === "TAHMINI");
  const gelisOfisi = inWindow.find((r) => r.baslangic.getTime() === gelis.getTime())?.officeId ?? null;

  return { gelis, cikis, tahminiCikis, devamEdiyor, aktif, gelisOfisi };
}
