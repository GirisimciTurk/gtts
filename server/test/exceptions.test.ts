import { describe, expect, it } from "vitest";
import { dayExceptions, type ExceptionInput } from "../src/compute/exceptions.js";

const t = (hhmm: string) => new Date(`2026-11-25T${hhmm}:00+03:00`);
const base = (o: Partial<ExceptionInput> = {}): ExceptionInput => ({
  now: t("23:00"),
  closed: true,
  expected: [{ baslangic: t("09:00"), bitis: t("18:00") }],
  gelis: t("09:05"),
  cikis: t("18:00"),
  tahminiCikis: false,
  devamEdiyor: false,
  aciklanmamisSn: 0,
  netCalismaSn: 8 * 3600,
  gunlukSinirAsildi: false,
  planGirildi: true,
  planDeadline: t("11:00"),
  sahaGunu: false,
  farkliAgOlay: 0,
  ajanDurdurma: 0,
  yillikFazlaSn: 0,
  molaSn: 0,
  molaHakkiSn: null,
  ...o,
});
const turler = (o: Partial<ExceptionInput>) => dayExceptions(base(o)).map((e) => e.tur);

describe("günlük istisnalar", () => {
  it("toleransın içindeki normal gün istisnasızdır", () => {
    expect(turler({})).toEqual([]);
    expect(turler({ gelis: t("09:10"), cikis: t("17:50") })).toEqual([]);
  });

  it("son işlemi mesai bitiminden en fazla 20 dakika önce olan zamanında çıkmış sayılır", () => {
    expect(turler({ cikis: t("17:40") })).toEqual([]);
    expect(turler({ cikis: t("17:39") })).toEqual(["ERKEN_CIKMA"]);
    // Geç gelme toleransı 10 dakika kalır.
    expect(turler({ gelis: t("09:11") })).toEqual(["GEC_GELME"]);
  });

  it("geç gelme ve erken çıkma beklenen aralığa göre", () => {
    const [gec, erken] = dayExceptions(base({ gelis: t("09:11"), cikis: t("17:00") }));
    expect(gec).toMatchObject({ tur: "GEC_GELME", beklenen: t("09:00"), gerceklesen: t("09:11") });
    expect(erken).toMatchObject({ tur: "ERKEN_CIKMA", beklenen: t("18:00"), gerceklesen: t("17:00") });
    // Öğleden sonra izinli: beklenen aralık 13:00'te biter, 13:00 çıkış erken değildir.
    expect(turler({ expected: [{ baslangic: t("09:00"), bitis: t("13:00") }], cikis: t("13:00") })).toEqual([]);
    // Tam gün izin / tatil: hiçbir uyarı yok (plan dahil).
    expect(turler({ expected: [], gelis: null, cikis: null, planGirildi: false })).toEqual([]);
  });

  it("bugün: henüz gelmeyen geç sayılır, süren gün erken çıkış sayılmaz", () => {
    const bugun = { closed: false, now: t("10:00"), gelis: null, cikis: null, planGirildi: false };
    expect(turler(bugun)).toEqual(["GEC_GELME"]);
    expect(turler({ closed: false, now: t("15:00"), cikis: t("15:00"), devamEdiyor: true })).toEqual([]);
    expect(turler({ ...bugun, now: t("11:30"), gelis: t("08:55") })).toEqual(["PLAN_YOK"]);
  });

  it("tahmini çıkış, açıklanmamış süre, farklı ağ, ajan durdurma, günlük sınır", () => {
    expect(turler({ tahminiCikis: true, cikis: t("16:00") })).toEqual(["CIKIS_TAHMINI"]);
    expect(turler({ aciklanmamisSn: 3601, farkliAgOlay: 3, ajanDurdurma: 1, gunlukSinirAsildi: true })).toEqual([
      "ACIKLANMAMIS_60",
      "FARKLI_AG",
      "AJAN_DURDURMA",
      "GUNLUK_SINIR",
    ]);
    expect(turler({ farkliAgOlay: 3, sahaGunu: true })).toEqual([]);
  });

  it("yıllık fazla çalışma: 220 saatte ön uyarı, 270 saatte aşım; kural uygulanmıyorsa yok", () => {
    expect(dayExceptions(base({ molaSn: 3000, molaHakkiSn: 3600 }))).toEqual([]);
    expect(dayExceptions(base({ molaSn: 4000, molaHakkiSn: 3600 }))[0]).toMatchObject({ tur: "MOLA_ASIMI", deger: 4000, esik: 3600 });
    expect(dayExceptions(base({ molaSn: 4000 }))).toEqual([]);
    expect(dayExceptions(base({ yillikFazlaSn: 221 * 3600 }))[0]).toMatchObject({ tur: "YILLIK_TAVAN", esik: 220 * 3600 });
    expect(dayExceptions(base({ yillikFazlaSn: 270 * 3600 }))[0]).toMatchObject({ tur: "YILLIK_TAVAN", esik: 270 * 3600 });
    expect(turler({ yillikFazlaSn: null })).toEqual([]);
  });
});
