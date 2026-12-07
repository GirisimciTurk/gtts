import { describe, expect, it } from "vitest";
import { classifiableIntervals, hasClockSkew, isDelayed, matchesOfficeNetwork, overlapsAny, type TimedEvent, eventTime, trustedTime } from "../src/agent/ingest-logic.js";

const t = (hhmm: string) => new Date(`2026-12-01T${hhmm}:00+03:00`);
const ev = (tip: TimedEvent["tip"], hhmm: string): TimedEvent => ({ tip, zaman: t(hhmm) });

describe("hasClockSkew", () => {
  it("2 dakikaya kadar sapmayı kabul eder", () => {
    expect(hasClockSkew(new Date("2026-12-01T10:00:00Z"), new Date("2026-12-01T10:02:00Z"))).toBe(false);
  });
  it("2 dakikayı aşan sapmayı işaretler (iki yönde)", () => {
    expect(hasClockSkew(new Date("2026-12-01T10:00:00Z"), new Date("2026-12-01T10:02:01Z"))).toBe(true);
    expect(hasClockSkew(new Date("2026-12-01T10:02:01Z"), new Date("2026-12-01T10:00:00Z"))).toBe(true);
  });
});

describe("isDelayed", () => {
  it("gönderimden 10 dakikadan eski olayı gecikmeli sayar", () => {
    expect(isDelayed(t("09:00"), t("09:11"))).toBe(true);
    expect(isDelayed(t("09:00"), t("09:05"))).toBe(false);
  });
});

describe("matchesOfficeNetwork", () => {
  it("büyük/küçük harf farkını yok sayar", () => {
    expect(matchesOfficeNetwork("AA:BB:CC:DD:EE:FF", ["aa:bb:cc:dd:ee:ff"])).toBe(true);
  });
  it("MAC yoksa ya da ofiste kayıt yoksa bilinmiyor (null) döner", () => {
    expect(matchesOfficeNetwork(undefined, ["aa:bb:cc:dd:ee:ff"])).toBeNull();
    expect(matchesOfficeNetwork("aa:bb:cc:dd:ee:ff", [])).toBeNull();
  });
  it("farklı ağı false döner", () => {
    expect(matchesOfficeNetwork("11:22:33:44:55:66", ["aa:bb:cc:dd:ee:ff"])).toBe(false);
  });
});

describe("classifiableIntervals", () => {
  it("15 dakikadan uzun boşta kalmayı döndürür", () => {
    const r = classifiableIntervals([ev("IDLE_START", "10:02"), ev("IDLE_END", "10:21")]);
    expect(r).toEqual([{ baslangic: t("10:02"), bitis: t("10:21") }]);
  });
  it("15 dakika ve altını döndürmez", () => {
    expect(classifiableIntervals([ev("IDLE_START", "10:00"), ev("IDLE_END", "10:15")])).toEqual([]);
  });
  it("kilit aralığını da döndürür", () => {
    const r = classifiableIntervals([ev("LOCK", "12:00"), ev("UNLOCK", "12:40")]);
    expect(r).toEqual([{ baslangic: t("12:00"), bitis: t("12:40") }]);
  });
  it("boşta iken kilitlenmeyi tek aralık sayar", () => {
    const r = classifiableIntervals([
      ev("IDLE_START", "12:00"),
      ev("LOCK", "12:10"),
      ev("UNLOCK", "12:50"),
      ev("IDLE_END", "12:50"),
    ]);
    expect(r).toEqual([{ baslangic: t("12:00"), bitis: t("12:50") }]);
  });
  it("önceki gönderimde açılan aralığı kapatır", () => {
    const r = classifiableIntervals([ev("IDLE_END", "10:30")], ev("IDLE_START", "10:00"));
    expect(r).toEqual([{ baslangic: t("10:00"), bitis: t("10:30") }]);
  });
  it("sırasız gelen olayları zamana göre sıralar", () => {
    const r = classifiableIntervals([ev("IDLE_END", "10:30"), ev("IDLE_START", "10:00")]);
    expect(r).toHaveLength(1);
  });
});

describe("overlapsAny", () => {
  it("toplantıyla çakışan aralığı bulur", () => {
    const i = { baslangic: t("10:00"), bitis: t("10:30") };
    expect(overlapsAny(i, [{ baslangic: t("10:15"), bitis: t("11:00") }])).toBe(true);
    expect(overlapsAny(i, [{ baslangic: t("10:30"), bitis: t("11:00") }])).toBe(false);
  });
});

describe("gerçek zaman (açılış sayacı)", () => {
  const sunucu = new Date("2026-12-07T09:00:00Z");
  const c = "4d7a1f3e-0b1c-4c8e-9a51-2f3e8d6b7c10";

  it("aynı çalışmanın sayacıyla sunucu saatinden hesaplanır", () => {
    expect(trustedTime({ calisma: c, ms: 1_000 }, { calisma: c, ms: 61_000 }, sunucu)).toEqual(new Date("2026-12-07T08:59:00Z"));
  });

  it("çalışma farklıysa, sayaç yoksa ya da olay gönderimden sonraysa hesaplanmaz", () => {
    expect(trustedTime({ calisma: c, ms: 1 }, { calisma: "00000000-0000-4000-8000-000000000000", ms: 2 }, sunucu)).toBeNull();
    expect(trustedTime(undefined, { calisma: c, ms: 2 }, sunucu)).toBeNull();
    expect(trustedTime({ calisma: c, ms: 3 }, { calisma: c, ms: 2 }, sunucu)).toBeNull();
  });

  it("bildirilen zaman 2 dakikadan fazla saparsa gerçek zaman kaydedilir", () => {
    const bildirilen = new Date("2026-12-07T08:00:00Z");
    expect(eventTime(bildirilen, new Date("2026-12-07T08:01:59Z"))).toEqual({ zaman: bildirilen, bildirilen: null });
    expect(eventTime(bildirilen, null)).toEqual({ zaman: bildirilen, bildirilen: null });
    const gercek = new Date("2026-12-07T08:35:00Z");
    expect(eventTime(bildirilen, gercek)).toEqual({ zaman: gercek, bildirilen });
  });
});
