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
 * Bir iş günü penceresindeki aktif aralıklardan geliş ve çıkışı bulur.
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
      return c ? [{ ...r, ...c }] : [];
    })
    .sort((a, b) => a.baslangic.getTime() - b.baslangic.getTime());
  const merged = union(inWindow);
  if (merged.length === 0) return null;

  // Kısa aralarla ayrılan aktif aralıkları kümelere ayır.
  const clusters: Interval[][] = [];
  for (const m of merged) {
    const current = clusters[clusters.length - 1];
    const last = current?.[current.length - 1];
    if (current && last && m.baslangic.getTime() - last.bitis.getTime() <= SHORT_BREAK_MS) current.push(m);
    else clusters.push([m]);
  }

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
  const devamEdiyor = ending.some((r) => r.son === "DEVAM" && r.bitis.getTime() !== window.bitis.getTime());
  const tahminiCikis = !devamEdiyor && ending.length > 0 && ending.every((r) => r.son === "TAHMINI");
  const gelisOfisi = inWindow.find((r) => r.baslangic.getTime() === gelis.getTime())?.officeId ?? null;

  return { gelis, cikis, tahminiCikis, devamEdiyor, aktif, gelisOfisi };
}
