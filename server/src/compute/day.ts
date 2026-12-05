/**
 * Bir iş gününün hesaplanması: her an tek bir kategoriye atanır, çakışmalar sabit öncelikle çözülür.
 * Şartname v2 → Zaman hesaplama kuralları. Saf fonksiyondur; veritabanına dokunmaz.
 */
import type { DayStatus, TimeCategory } from "@gtts/api";
import { allRuns, effectiveWindow, workDay, type RawEvent } from "./activity.js";
import type { DayCalendar } from "./calendar.js";
import { clip, contains, intersect, ms, subtract, union, type Interval } from "./intervals.js";

/** Öğle arası kuralı: penceredeki ilk ve 30 dakikadan uzun boşta kalma ya da kilit MOLA sayılır. */
export const LUNCH_MIN_MS = 30 * 60 * 1000;
/** Günlük net çalışma sınırı (yönetici ve İK istisna ekranında uyarı). */
export const DAILY_LIMIT_MS = 11 * 60 * 60 * 1000;

export interface TimerInput {
  /** NULL = zamanlayıcı durduruldu. */
  taskId: string | null;
  zaman: Date;
}

export interface ClassificationInput {
  aralik: Interval;
  kategori: "TOPLANTI" | "MOLA" | "DIGER";
  /** Kaydedilme anı: aynı aralık yeniden sınıflandırılırsa sonuncusu geçerlidir. */
  zaman: Date;
}

export interface MeetingInput {
  id: string;
  aralik: Interval;
}

export interface AllocationInput {
  aralik: Interval;
  taskId: string;
  zaman: Date;
}

export interface DayInput {
  window: Interval;
  /**
   * Hesaplama anı: bugünse şu an, geçmiş günse pencere sonundan BOUNDARY_REACH_MS sonrası (05:00'i aşan
   * çalışmanın nereye yazılacağı ancak o zaman bilinir).
   */
  asOf: Date;
  /** Pencereden önceki 24 saati de içeren ajan olayları (açık kalan oturumlar için). */
  events: readonly RawEvent[];
  /** Etkin pencerenin zamanlayıcı olayları; pencere dışındakiler yok sayılır (zamanlayıcı ertesi güne taşınmaz). */
  timer: readonly TimerInput[];
  classifications: readonly ClassificationInput[];
  meetings: readonly MeetingInput[];
  /** Onaylı saha aralıkları (gerçekleşen, yoksa planlanan). */
  fieldDays: readonly Interval[];
  allocations: readonly AllocationInput[];
  /** Çalışanın ofisinin öğle arası penceresi. */
  lunch: Interval | null;
  calendar: DayCalendar;
  /** Onaylı geliş/çıkış düzeltmesi (en son onaylanan); null alan hesaplanan değeri korur. */
  mesaiDuzeltme?: { gelis: Date | null; cikis: Date | null } | null;
}

export interface TimeEntry extends Interval {
  kategori: TimeCategory;
  taskId: string | null;
  calendarEventId: string | null;
}

export interface DayTotals {
  gelis: Date | null;
  cikis: Date | null;
  tahminiCikis: boolean;
  devamEdiyor: boolean;
  gelisOfisi: number | null;
  gunDurumu: DayStatus;
  mesaiSn: number;
  netCalismaSn: number;
  aktifSn: number;
  gorevSn: number;
  toplantiSn: number;
  molaSn: number;
  sahaSn: number;
  digerSn: number;
  aciklanmamisSn: number;
  gorevOrani: number | null;
  beklenenSn: number;
  tatilCalismasiSn: number;
  gunlukSinirAsildi: boolean;
}

export interface DayResult {
  entries: TimeEntry[];
  totals: DayTotals;
  /** Öğle arası kuralıyla MOLA sayılan boşluk (açık sınıflandırma yoksa); ajan bunun için pencere açmaz. */
  lunchGap: Interval | null;
}

const PRIORITY: readonly TimeCategory[] = ["TOPLANTI", "MOLA", "SAHA", "DIGER", "GOREV", "GOREVSIZ", "ACIKLANMAMIS"];

const sec = (msValue: number) => Math.round(msValue / 1000);

export function computeDay(input: DayInput): DayResult {
  const { window, calendar } = input;
  const runs = allRuns(input.events, input.asOf);
  // 05:00 sınırını aşan çalışma kümesi bölünmez; gün, kümeye göre kaydırılmış pencerede hesaplanır.
  const etkin = effectiveWindow(runs, window);
  const wd = workDay(runs, etkin);
  const field = union(clip(input.fieldDays, window));

  // Geliş ve çıkış: ajan kaydı ve onaylı saha aralığının ilki ve sonu; onaylı düzeltme bunların yerine geçer.
  const fix = input.mesaiDuzeltme ?? null;
  const starts = [wd?.gelis, field[0]?.baslangic].filter((d): d is Date => !!d);
  const ends = [wd?.cikis, field[field.length - 1]?.bitis].filter((d): d is Date => !!d);
  const hesapGelis = starts.length ? new Date(Math.min(...starts.map((d) => d.getTime()))) : null;
  const hesapCikis = ends.length ? new Date(Math.max(...ends.map((d) => d.getTime()))) : null;
  let gelis = fix?.gelis ?? hesapGelis;
  let cikis = fix?.cikis ?? hesapCikis;
  if (gelis && cikis && gelis >= cikis) {
    // Düzeltme hesaplanan değerle çelişiyor (ör. yalnızca çıkış düzeltildi ama gelişten önce): yok sayılır.
    gelis = hesapGelis;
    cikis = hesapCikis;
  }
  // Sınırı kaymış günde (05:00'i aşan çalışma komşu güne yazıldı) saha ve düzeltme saatleri de etkin
  // pencerede kalır: aynı süre iki güne yazılmaz.
  if (gelis && gelis < etkin.baslangic) gelis = etkin.baslangic;
  if (cikis && cikis > etkin.bitis) cikis = etkin.bitis;
  if (!gelis || !cikis || gelis >= cikis) return { entries: [], totals: emptyTotals(calendar), lunchGap: null };
  const cikisDuzeltildi = !!fix?.cikis && cikis.getTime() === fix.cikis.getTime();
  const day: Interval = { baslangic: gelis, bitis: cikis };
  const sahaBitirdi = cikisDuzeltildi || (field.length > 0 && cikis.getTime() === field[field.length - 1]!.bitis.getTime());

  const aktif = wd?.aktif ?? [];
  // Geliş ile çıkış arasında bilgisayar başında olunmayan süre (15 dk'dan uzun boşluklar).
  const gaps = subtract(day, aktif);
  const lunchGap = input.lunch ? firstLunchGap(gaps, input.lunch) : null;

  const meetings = input.meetings.flatMap((m) => {
    const c = intersect(m.aralik, day);
    return c ? [{ ...c, id: m.id }] : [];
  });
  const classifications = input.classifications.filter((c) => intersect(c.aralik, day));
  // Zamanlayıcı iş günü sınırını geçmez: önceki günde başlatılıp durdurulmayan görev bu güne taşınmaz.
  const timer = input.timer
    .filter((t) => t.zaman >= etkin.baslangic && t.zaman < etkin.bitis)
    .sort((a, b) => a.zaman.getTime() - b.zaman.getTime());
  const allocations = input.allocations.filter((a) => intersect(a.aralik, day));

  // Kategorinin değişebileceği bütün sınır noktaları.
  const points = new Set<number>([gelis.getTime(), cikis.getTime()]);
  const add = (i: Interval) => {
    for (const t of [i.baslangic.getTime(), i.bitis.getTime()]) {
      if (t > gelis.getTime() && t < cikis.getTime()) points.add(t);
    }
  };
  [...aktif, ...field, ...meetings, ...allocations.map((a) => a.aralik), ...classifications.map((c) => c.aralik)].forEach(add);
  if (lunchGap) add(lunchGap);
  for (const t of timer) add({ baslangic: t.zaman, bitis: t.zaman });
  const sortedPoints = [...points].sort((a, b) => a - b);

  const entries: TimeEntry[] = [];
  for (let i = 0; i + 1 < sortedPoints.length; i++) {
    const slice = { baslangic: new Date(sortedPoints[i]!), bitis: new Date(sortedPoints[i + 1]!) };
    const mid = new Date((sortedPoints[i]! + sortedPoints[i + 1]!) / 2);
    const entry = categorize(slice, {
      aktif: aktif.some((a) => contains(a, mid)),
      meeting: meetings.find((m) => contains(m, mid)),
      classification: latest(classifications.filter((c) => contains(c.aralik, mid))),
      lunch: lunchGap ? contains(lunchGap, mid) : false,
      saha: field.some((f) => contains(f, mid)),
      taskId: timerTaskAt(timer, mid),
      allocation: latest(allocations.filter((a) => contains(a.aralik, mid))),
    });
    const prev = entries[entries.length - 1];
    if (prev && prev.kategori === entry.kategori && prev.taskId === entry.taskId && prev.calendarEventId === entry.calendarEventId && prev.bitis.getTime() === entry.baslangic.getTime()) {
      prev.bitis = entry.bitis;
    } else {
      entries.push(entry);
    }
  }

  const sum = (k: TimeCategory) => entries.filter((e) => e.kategori === k).reduce((s, e) => s + ms(e), 0);
  const gorev = sum("GOREV");
  const gorevsiz = sum("GOREVSIZ");
  const mola = sum("MOLA");
  const mesai = ms(day);
  const net = mesai - mola;
  const calisilan = entries.filter((e) => e.kategori !== "MOLA");
  // Pencere sınırından taşan çalışma günün durumunu sürdürür (tatil gecesi 05:20'ye süren çalışma tatildedir).
  const calisilmayan = calendar.calisilmayan.map((o) => ({
    baslangic: o.baslangic.getTime() === window.baslangic.getTime() && etkin.baslangic < o.baslangic ? etkin.baslangic : o.baslangic,
    bitis: o.bitis.getTime() === window.bitis.getTime() && etkin.bitis > o.bitis ? etkin.bitis : o.bitis,
  }));
  const tatilCalismasi = calisilmayan.reduce(
    (s, off) => s + clip(calisilan, off).reduce((t, e) => t + ms(e), 0),
    0,
  );

  return {
    entries,
    lunchGap,
    totals: {
      gelis,
      cikis,
      tahminiCikis: !sahaBitirdi && (wd?.tahminiCikis ?? false),
      devamEdiyor: !sahaBitirdi && (wd?.devamEdiyor ?? false),
      gelisOfisi: wd && wd.gelis.getTime() === gelis.getTime() ? wd.gelisOfisi : null,
      gunDurumu: calendar.gunDurumu,
      mesaiSn: sec(mesai),
      netCalismaSn: sec(net),
      aktifSn: sec(gorev + gorevsiz),
      gorevSn: sec(gorev),
      toplantiSn: sec(sum("TOPLANTI")),
      molaSn: sec(mola),
      sahaSn: sec(sum("SAHA")),
      digerSn: sec(sum("DIGER")),
      aciklanmamisSn: sec(sum("ACIKLANMAMIS")),
      gorevOrani: gorev + gorevsiz > 0 ? Math.round((gorev / (gorev + gorevsiz)) * 1000) / 1000 : null,
      beklenenSn: sec(calendar.beklenenMs),
      tatilCalismasiSn: sec(tatilCalismasi),
      gunlukSinirAsildi: net > DAILY_LIMIT_MS,
    },
  };
}

function emptyTotals(calendar: DayCalendar): DayTotals {
  return {
    gelis: null,
    cikis: null,
    tahminiCikis: false,
    devamEdiyor: false,
    gelisOfisi: null,
    gunDurumu: calendar.gunDurumu,
    mesaiSn: 0,
    netCalismaSn: 0,
    aktifSn: 0,
    gorevSn: 0,
    toplantiSn: 0,
    molaSn: 0,
    sahaSn: 0,
    digerSn: 0,
    aciklanmamisSn: 0,
    gorevOrani: null,
    beklenenSn: sec(calendar.beklenenMs),
    tatilCalismasiSn: 0,
    gunlukSinirAsildi: false,
  };
}

/** Öğle penceresinde başlayan ilk ve 30 dakikadan uzun boşluk. */
export function firstLunchGap(gaps: readonly Interval[], lunch: Interval): Interval | null {
  return gaps.find((g) => contains(lunch, g.baslangic) && ms(g) > LUNCH_MIN_MS) ?? null;
}

function latest<T extends { zaman: Date }>(items: readonly T[]): T | undefined {
  return items.reduce<T | undefined>((best, x) => (!best || x.zaman > best.zaman ? x : best), undefined);
}

/** Zamanlayıcının o anda seçili görevi (NULL = kapalı). */
function timerTaskAt(timer: readonly TimerInput[], t: Date): string | null {
  let task: string | null = null;
  for (const ev of timer) {
    if (ev.zaman > t) break;
    task = ev.taskId;
  }
  return task;
}

interface SliceFacts {
  aktif: boolean;
  meeting: (Interval & { id: string }) | undefined;
  classification: ClassificationInput | undefined;
  lunch: boolean;
  saha: boolean;
  taskId: string | null;
  allocation: AllocationInput | undefined;
}

/**
 * Kategori önceliği: TOPLANTI > MOLA > SAHA > DİĞER > GÖREV > GÖREVSİZ > AÇIKLANMAMIŞ.
 * Çalışanın açık sınıflandırması öğle arası kuralının yerine geçer (akşam raporunda değiştirilebilir).
 * Akşam raporu dağıtımı GÖREVSİZ ve AÇIKLANMAMIŞ süreyi göreve çevirir; SAHA kategorisi kalır, göreve yazılır.
 */
function categorize(slice: Interval, f: SliceFacts): TimeEntry {
  const candidates = new Set<TimeCategory>();
  if (f.meeting || f.classification?.kategori === "TOPLANTI") candidates.add("TOPLANTI");
  if (f.classification?.kategori === "MOLA" || (f.lunch && !f.classification)) candidates.add("MOLA");
  if (f.saha) candidates.add("SAHA");
  if (f.classification?.kategori === "DIGER") candidates.add("DIGER");
  if (f.aktif) candidates.add(f.taskId ? "GOREV" : "GOREVSIZ");
  candidates.add("ACIKLANMAMIS");
  let kategori = PRIORITY.find((k) => candidates.has(k))!;

  let taskId = kategori === "GOREV" ? f.taskId : null;
  if (f.allocation && (kategori === "GOREVSIZ" || kategori === "ACIKLANMAMIS" || kategori === "SAHA")) {
    taskId = f.allocation.taskId;
    if (kategori !== "SAHA") kategori = "GOREV";
  }
  return {
    ...slice,
    kategori,
    taskId,
    calendarEventId: kategori === "TOPLANTI" ? (f.meeting?.id ?? null) : null,
  };
}
