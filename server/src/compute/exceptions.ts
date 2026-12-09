/**
 * Günlük istisna kuralları (saf). Şartname v2 → Günlük istisnalar; Fazla çalışma ve yasal sınırlar.
 * Geç gelme toleransı 10 dakika, erken çıkma toleransı 20 dakikadır: son işlemini mesai bitiminden en fazla 20
 * dakika önce yapıp sonra işlem yapmayan zamanında çıkmış sayılır (kullanıcı kararı, 9 Aralık 2026). Uyarılar yalnızca çalışma beklenen aralıklar için
 * üretilir: beklenen aralıklar mesai saatlerinden tatil, izin ve rapor çıkarılarak bulunur.
 */
import type { ExceptionType } from "@gtts/api";
import type { Interval } from "./intervals.js";

export const LATE_TOLERANCE_MS = 10 * 60 * 1000;
export const EARLY_LEAVE_TOLERANCE_MS = 20 * 60 * 1000;
export const UNEXPLAINED_LIMIT_SN = 60 * 60;
export const WEEKLY_LIMIT_SN = 45 * 3600;
export const YEARLY_WARN_SN = 220 * 3600;
export const YEARLY_LIMIT_SN = 270 * 3600;
/** İK'nın gördüğü türler. */
export const HR_TYPES: ReadonlySet<ExceptionType> = new Set(["GEC_GELME", "ERKEN_CIKMA", "GUNLUK_SINIR", "YILLIK_TAVAN"]);

export interface ExceptionInput {
  now: Date;
  /** Gün kapandı mı (05:00 + bekleme payı). */
  closed: boolean;
  /** Çalışma beklenen aralıklar, sıralı. */
  expected: readonly Interval[];
  gelis: Date | null;
  cikis: Date | null;
  tahminiCikis: boolean;
  devamEdiyor: boolean;
  aciklanmamisSn: number;
  netCalismaSn: number;
  gunlukSinirAsildi: boolean;
  planGirildi: boolean;
  /** Plan için son an (yerel 11:00). */
  planDeadline: Date;
  sahaGunu: boolean;
  farkliAgOlay: number;
  ajanDurdurma: number;
  /** Mola süresi (sn). */
  molaSn: number;
  /** Günlük mola hakkı (sn); null: kural uygulanmaz. */
  molaHakkiSn: number | null;
  /** Takvim yılında tarihe kadar fazla çalışma (haftalık 45 saati aşan); null: kural uygulanmaz. */
  yillikFazlaSn: number | null;
  /** Esnek mesai: geç gelme ve erken çıkma aranmaz (beklenen süre aynı kalır). */
  esnek?: boolean;
}

export interface DayException {
  tur: ExceptionType;
  beklenen: Date | null;
  gerceklesen: Date | null;
  deger: number | null;
  esik: number | null;
}

const ex = (tur: ExceptionType, o: Partial<Omit<DayException, "tur">> = {}): DayException => ({
  tur,
  beklenen: o.beklenen ?? null,
  gerceklesen: o.gerceklesen ?? null,
  deger: o.deger ?? null,
  esik: o.esik ?? null,
});

export function dayExceptions(i: ExceptionInput): DayException[] {
  const out: DayException[] = [];
  const first = i.expected[0];
  const last = i.expected[i.expected.length - 1];

  if (first && !i.esnek) {
    const limit = first.baslangic.getTime() + LATE_TOLERANCE_MS;
    if (i.gelis ? i.gelis.getTime() > limit : i.now.getTime() > limit && !i.closed) {
      out.push(ex("GEC_GELME", { beklenen: first.baslangic, gerceklesen: i.gelis }));
    }
  }
  const dayOver = i.closed || !i.devamEdiyor;
  if (last && !i.esnek && i.cikis && dayOver && !i.tahminiCikis && i.cikis.getTime() < last.bitis.getTime() - EARLY_LEAVE_TOLERANCE_MS) {
    out.push(ex("ERKEN_CIKMA", { beklenen: last.bitis, gerceklesen: i.cikis }));
  }
  if (i.closed && i.tahminiCikis && i.cikis) out.push(ex("CIKIS_TAHMINI", { gerceklesen: i.cikis }));
  if (i.aciklanmamisSn > UNEXPLAINED_LIMIT_SN) out.push(ex("ACIKLANMAMIS_60", { deger: i.aciklanmamisSn }));
  if (first && !i.planGirildi && i.now >= i.planDeadline) out.push(ex("PLAN_YOK"));
  if (i.farkliAgOlay > 0 && !i.sahaGunu) out.push(ex("FARKLI_AG", { deger: i.farkliAgOlay }));
  if (i.ajanDurdurma > 0) out.push(ex("AJAN_DURDURMA", { deger: i.ajanDurdurma }));
  if (i.molaHakkiSn !== null && i.molaSn > i.molaHakkiSn) out.push(ex("MOLA_ASIMI", { deger: i.molaSn, esik: i.molaHakkiSn }));
  if (i.gunlukSinirAsildi) out.push(ex("GUNLUK_SINIR", { deger: i.netCalismaSn }));
  if (i.yillikFazlaSn !== null && i.yillikFazlaSn >= YEARLY_WARN_SN) {
    out.push(ex("YILLIK_TAVAN", { deger: i.yillikFazlaSn, esik: i.yillikFazlaSn >= YEARLY_LIMIT_SN ? YEARLY_LIMIT_SN : YEARLY_WARN_SN }));
  }
  return out;
}
