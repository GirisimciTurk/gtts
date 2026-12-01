/** Yarı açık zaman aralıkları [baslangic, bitis) üzerinde küme işlemleri. */
import type { Interval } from "./tz.js";

export type { Interval };

export const ms = (i: Interval) => i.bitis.getTime() - i.baslangic.getTime();

/** Aralıkları sıralar ve çakışan ya da bitişik olanları birleştirir; boş aralıkları atar. */
export function union(intervals: readonly Interval[]): Interval[] {
  const sorted = intervals
    .filter((i) => i.bitis > i.baslangic)
    .sort((a, b) => a.baslangic.getTime() - b.baslangic.getTime());
  const out: Interval[] = [];
  for (const i of sorted) {
    const last = out[out.length - 1];
    if (last && i.baslangic <= last.bitis) {
      if (i.bitis > last.bitis) last.bitis = i.bitis;
    } else {
      out.push({ baslangic: i.baslangic, bitis: i.bitis });
    }
  }
  return out;
}

/** İki aralığın kesişimi; kesişmiyorsa null. */
export function intersect(a: Interval, b: Interval): Interval | null {
  const baslangic = a.baslangic > b.baslangic ? a.baslangic : b.baslangic;
  const bitis = a.bitis < b.bitis ? a.bitis : b.bitis;
  return bitis > baslangic ? { baslangic, bitis } : null;
}

/** Aralıkları bir pencereye kırpar. */
export function clip(intervals: readonly Interval[], window: Interval): Interval[] {
  return intervals.flatMap((i) => intersect(i, window) ?? []);
}

/** `base` aralığından `minus` aralıklarını çıkarır. */
export function subtract(base: Interval, minus: readonly Interval[]): Interval[] {
  let rest: Interval[] = [base];
  for (const m of union(minus)) {
    rest = rest.flatMap((r) => {
      if (m.bitis <= r.baslangic || m.baslangic >= r.bitis) return [r];
      const parts: Interval[] = [];
      if (m.baslangic > r.baslangic) parts.push({ baslangic: r.baslangic, bitis: m.baslangic });
      if (m.bitis < r.bitis) parts.push({ baslangic: m.bitis, bitis: r.bitis });
      return parts;
    });
  }
  return rest;
}

/** Aralıkların toplam süresi (ms); çakışmalar bir kez sayılır. */
export function totalMs(intervals: readonly Interval[]): number {
  return union(intervals).reduce((sum, i) => sum + ms(i), 0);
}

/** Bir an aralığın içinde mi. */
export function contains(i: Interval, t: Date): boolean {
  return i.baslangic <= t && t < i.bitis;
}
