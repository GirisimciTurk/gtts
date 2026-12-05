import type { AgentEventType } from "@gtts/api";
import { describe, expect, it } from "vitest";
import type { RawEvent } from "../src/compute/activity.js";
import { dayCalendar, type EmployeeCalendar } from "../src/compute/calendar.js";
import { applyOverrides, personalWindow } from "../src/compute/collection.js";
import { computeDay, type DayInput } from "../src/compute/day.js";
import { accruals, entitlementDays } from "../src/compute/leave.js";
import { addDays, businessDayOf, businessDayWindow, localRange, zonedToUtc } from "../src/compute/tz.js";

const TZ = "Europe/Istanbul";
const GUN = "2026-12-01"; // Salı
const at = (hhmm: string, date = GUN) => zonedToUtc(date, hhmm, TZ);
const iv = (a: string, b: string) => ({ baslangic: at(a), bitis: at(b) });
const H = 3600;
const M = 60;

const emp: EmployeeCalendar = {
  saatDilimi: TZ,
  mesaiBaslangic: "09:00",
  mesaiBitis: "18:00",
  calismaGunleri: [1, 2, 3, 4, 5],
};

function ev(tip: AgentEventType, hhmm: string, date = GUN, deviceId = "d1"): RawEvent {
  return { deviceId, tip, zaman: at(hhmm, date), officeId: 1 };
}

/** [from, to) arasında 5 dakikada bir HEARTBEAT (from dahil değil). */
function heartbeats(from: string, to: string, deviceId = "d1"): RawEvent[] {
  const out: RawEvent[] = [];
  for (let t = at(from).getTime() + 5 * 60_000; t < at(to).getTime(); t += 5 * 60_000) {
    out.push({ deviceId, tip: "HEARTBEAT", zaman: new Date(t), officeId: 1 });
  }
  return out;
}

function input(partial: Partial<DayInput> & { date?: string } = {}): DayInput {
  const date = partial.date ?? GUN;
  const window = businessDayWindow(date, TZ);
  return {
    window,
    asOf: window.bitis,
    events: [],
    timer: [],
    classifications: [],
    meetings: [],
    fieldDays: [],
    allocations: [],
    lunch: localRange(date, "12:00", "14:00", TZ),
    calendar: dayCalendar(date, window, emp, [], [], []),
    ...partial,
  };
}

/** 08:47 geliş, 12:30–13:20 öğle, 18:00 kilit. */
const normalDay: RawEvent[] = [
  ev("UNLOCK", "08:47"),
  ...heartbeats("08:47", "12:30"),
  ev("IDLE_START", "12:30"),
  ev("IDLE_END", "13:20"),
  ...heartbeats("13:20", "18:00"),
  ev("LOCK", "18:00"),
];

describe("saat dilimi", () => {
  it("05:00'ten önceki anı önceki iş gününe yazar", () => {
    expect(businessDayOf(at("04:59", "2026-12-02"), TZ)).toBe("2026-12-01");
    expect(businessDayOf(at("05:00", "2026-12-02"), TZ)).toBe("2026-12-02");
  });

  it("Boston için yaz saatini hesaba katar", () => {
    expect(zonedToUtc("2026-07-01", "09:00", "America/New_York").toISOString()).toBe("2026-07-01T13:00:00.000Z");
    expect(zonedToUtc("2026-12-01", "09:00", "America/New_York").toISOString()).toBe("2026-12-01T14:00:00.000Z");
    // 8 Mart 2026, 02:30 yaşanmaz (saat ileri alınır): sonraki geçerli an.
    expect(zonedToUtc("2026-03-08", "02:30", "America/New_York").toISOString()).toBe("2026-03-08T07:30:00.000Z");
  });

  it("iş günü penceresi 05:00'ten ertesi 05:00'e", () => {
    const w = businessDayWindow(GUN, TZ);
    expect(w.baslangic.toISOString()).toBe("2026-12-01T02:00:00.000Z");
    expect(w.bitis.toISOString()).toBe("2026-12-02T02:00:00.000Z");
    expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
  });
});

describe("günlük hesaplama", () => {
  it("normal günde geliş, çıkış, öğle arası ve görev süresini hesaplar", () => {
    const { totals, entries } = computeDay(
      input({
        events: normalDay,
        timer: [
          { taskId: "t1", zaman: at("09:00") },
          { taskId: null, zaman: at("11:00") },
        ],
        meetings: [{ id: "m1", aralik: iv("15:00", "16:00") }],
      }),
    );
    expect(totals.gelis).toEqual(at("08:47"));
    expect(totals.cikis).toEqual(at("18:00"));
    expect(totals.tahminiCikis).toBe(false);
    expect(totals.mesaiSn).toBe(9 * H + 13 * M);
    expect(totals.molaSn).toBe(50 * M); // öğle kuralı: pencerede ilk ve 30 dk'dan uzun
    expect(totals.toplantiSn).toBe(H);
    expect(totals.gorevSn).toBe(2 * H);
    expect(totals.aktifSn).toBe(9 * H + 13 * M - 50 * M - H);
    expect(totals.netCalismaSn).toBe(9 * H + 13 * M - 50 * M);
    expect(totals.aciklanmamisSn).toBe(0);
    expect(totals.beklenenSn).toBe(9 * H);
    expect(totals.gunDurumu).toBe("NORMAL");
    expect(totals.gelisOfisi).toBe(1);
    // Zaman çizelgesi boşluksuz ve sıralı.
    for (let i = 1; i < entries.length; i++) expect(entries[i]!.baslangic).toEqual(entries[i - 1]!.bitis);
    expect(entries.find((e) => e.kategori === "TOPLANTI")?.calendarEventId).toBe("m1");
  });

  it("onaylı geliş/çıkış düzeltmesi hesaplananın yerine geçer; çelişen düzeltme yok sayılır", () => {
    const { totals, entries } = computeDay(input({ events: normalDay, mesaiDuzeltme: { gelis: at("08:00"), cikis: null } }));
    expect(totals.gelis).toEqual(at("08:00"));
    expect(totals.cikis).toEqual(at("18:00"));
    expect(entries[0]).toMatchObject({ baslangic: at("08:00"), kategori: "ACIKLANMAMIS" });
    expect(totals.mesaiSn).toBe(10 * H);
    // Çıkış düzeltmesi tahmini çıkışı kaldırır.
    const cikis = computeDay(input({ events: normalDay, mesaiDuzeltme: { gelis: null, cikis: at("19:00") } })).totals;
    expect(cikis.cikis).toEqual(at("19:00"));
    expect(cikis.tahminiCikis).toBe(false);
    // Ajan kaydı olmayan gün yalnızca iki uç da verilirse açılır.
    expect(computeDay(input({ events: [], mesaiDuzeltme: { gelis: at("09:00"), cikis: at("17:00") } })).totals.mesaiSn).toBe(8 * H);
    expect(computeDay(input({ events: [], mesaiDuzeltme: { gelis: at("09:00"), cikis: null } })).totals.gelis).toBeNull();
    const ters = computeDay(input({ events: normalDay, mesaiDuzeltme: { gelis: null, cikis: at("08:00") } })).totals;
    expect(ters.cikis).toEqual(at("18:00"));
  });

  it("gece kendiliğinden uyanan bilgisayarı geliş ya da çıkış saymaz", () => {
    const { totals } = computeDay(
      input({
        events: [
          ev("WAKE", "06:10"),
          ev("SLEEP", "06:11"),
          ...normalDay,
          ev("WAKE", "03:00", "2026-12-02"),
          ev("SLEEP", "03:01", "2026-12-02"),
        ],
      }),
    );
    expect(totals.gelis).toEqual(at("08:47"));
    expect(totals.cikis).toEqual(at("18:00"));
  });

  it("kapanış olayı yoksa son HEARTBEAT'i tahmini çıkış sayar", () => {
    const { totals } = computeDay(
      input({ events: [ev("UNLOCK", "09:00"), ...heartbeats("09:00", "17:42")] }),
    );
    expect(totals.cikis).toEqual(at("17:40"));
    expect(totals.tahminiCikis).toBe(true);
  });

  it("boşta bırakılıp gidilirse çıkış son girdi anıdır, sonraki kilit değil", () => {
    const { totals } = computeDay(
      input({
        events: [ev("UNLOCK", "09:00"), ...heartbeats("09:00", "18:00"), ev("IDLE_START", "18:00"), ev("LOCK", "18:15")],
      }),
    );
    expect(totals.cikis).toEqual(at("18:00"));
    expect(totals.aciklanmamisSn).toBe(0);
  });

  it("kısa kilit aktif sürede kalır, uzun boşta kalma açıklanmamış olur", () => {
    const { totals } = computeDay(
      input({
        events: [
          ev("UNLOCK", "09:00"),
          ...heartbeats("09:00", "10:00"),
          ev("LOCK", "10:00"),
          ev("UNLOCK", "10:05"), // 5 dk: aktif
          ...heartbeats("10:05", "15:00"),
          ev("IDLE_START", "15:00"),
          ev("IDLE_END", "15:40"), // öğle penceresi dışı: açıklanmamış
          ...heartbeats("15:40", "18:00"),
          ev("LOCK", "18:00"),
        ],
      }),
    );
    expect(totals.aciklanmamisSn).toBe(40 * M);
    expect(totals.aktifSn).toBe(9 * H - 40 * M);
    expect(totals.netCalismaSn).toBe(9 * H); // açıklanmamış net çalışmaya dahildir
  });

  it("öğle arası kuralı yalnızca ilk uzun boşluğa uygulanır, açık sınıflandırma kuralı ezer", () => {
    const events = [
      ev("UNLOCK", "09:00"),
      ...heartbeats("09:00", "12:00"),
      ev("LOCK", "12:00"),
      ev("UNLOCK", "12:45"),
      ...heartbeats("12:45", "13:15"),
      ev("LOCK", "13:15"),
      ev("UNLOCK", "13:55"),
      ...heartbeats("13:55", "18:00"),
      ev("LOCK", "18:00"),
    ];
    const kural = computeDay(input({ events })).totals;
    expect(kural.molaSn).toBe(45 * M);
    expect(kural.aciklanmamisSn).toBe(40 * M);

    const duzeltilmis = computeDay(
      input({
        events,
        classifications: [
          { aralik: iv("12:00", "12:45"), kategori: "DIGER", zaman: at("19:00") },
          { aralik: iv("13:15", "13:55"), kategori: "MOLA", zaman: at("19:00") },
        ],
      }),
    ).totals;
    expect(duzeltilmis.molaSn).toBe(40 * M);
    expect(duzeltilmis.digerSn).toBe(45 * M);
    expect(duzeltilmis.aciklanmamisSn).toBe(0);
  });

  it("toplantı molayı, mola görevi ezer", () => {
    const { totals } = computeDay(
      input({
        events: normalDay,
        timer: [{ taskId: "t1", zaman: at("08:00") }],
        meetings: [{ id: "m1", aralik: iv("12:15", "13:00") }],
      }),
    );
    // 12:15–13:00 toplantı (öğle boşluğunun 12:30–13:00 kısmı dahil), kalan öğle 13:00–13:20 mola.
    expect(totals.toplantiSn).toBe(45 * M);
    expect(totals.molaSn).toBe(20 * M);
  });

  it("akşam raporu dağıtımı görevsiz süreyi göreve çevirir", () => {
    const { totals, entries } = computeDay(
      input({
        events: normalDay,
        allocations: [{ aralik: iv("14:00", "16:00"), taskId: "t9", zaman: at("18:30") }],
      }),
    );
    expect(totals.gorevSn).toBe(2 * H);
    expect(entries.some((e) => e.kategori === "GOREV" && e.taskId === "t9")).toBe(true);
  });

  it("saha gününde geliş ve çıkış saha saatleridir", () => {
    const window = businessDayWindow(GUN, TZ);
    const fieldDays = [iv("08:30", "17:00")];
    const { totals } = computeDay(
      input({ fieldDays, calendar: dayCalendar(GUN, window, emp, [], [], fieldDays) }),
    );
    expect(totals.gelis).toEqual(at("08:30"));
    expect(totals.cikis).toEqual(at("17:00"));
    expect(totals.sahaSn).toBe(8 * H + 30 * M);
    expect(totals.gunDurumu).toBe("SAHA");
    expect(totals.tahminiCikis).toBe(false);
  });

  it("çalışma yoksa yalnızca gün durumu ve beklenen süre döner", () => {
    const { totals, entries } = computeDay(input());
    expect(entries).toHaveLength(0);
    expect(totals.gelis).toBeNull();
    expect(totals.beklenenSn).toBe(9 * H);
  });

  it("gün sürerken hesaplama anına kadar olan değerleri verir", () => {
    const asOf = at("11:02");
    const { totals } = computeDay(
      input({ asOf, events: [ev("UNLOCK", "09:00"), ...heartbeats("09:00", "11:01")] }),
    );
    expect(totals.devamEdiyor).toBe(true);
    expect(totals.cikis).toEqual(asOf);
  });

  it("iki cihazın aktifliği birleştirilir", () => {
    const { totals } = computeDay(
      input({
        events: [
          ev("UNLOCK", "09:00", GUN, "d1"),
          ...heartbeats("09:00", "12:00", "d1"),
          ev("LOCK", "12:00", GUN, "d1"),
          ev("UNLOCK", "11:30", GUN, "d2"),
          ...heartbeats("11:30", "17:00", "d2"),
          ev("LOCK", "17:00", GUN, "d2"),
        ],
      }),
    );
    expect(totals.gelis).toEqual(at("09:00"));
    expect(totals.cikis).toEqual(at("17:00"));
    expect(totals.aktifSn).toBe(8 * H);
  });
});

describe("gün sınırı (05:00)", () => {
  const YARIN = "2026-12-02"; // Çarşamba
  /** (a, b) arasında 5 dakikada bir HEARTBEAT. */
  const nabiz = (a: Date, b: Date): RawEvent[] => {
    const out: RawEvent[] = [];
    for (let t = a.getTime() + 5 * 60_000; t < b.getTime(); t += 5 * 60_000) out.push({ deviceId: "d1", tip: "HEARTBEAT", zaman: new Date(t), officeId: 1 });
    return out;
  };
  // 1 Aralık 22:00 – 2 Aralık 05:20 kesintisiz.
  const gece = [ev("UNLOCK", "22:00"), ...nabiz(at("22:00"), at("05:20", YARIN)), ev("LOCK", "05:20", YARIN)];
  const tatil = (date: string) => dayCalendar(date, businessDayWindow(date, TZ), emp, [{ kapsam: "TAM", baslangicSaati: null }], [], []);

  it("05:00'i az aşan gece çalışması önceki günün çıkışını uzatır; ertesi gün çalışılmış sayılmaz", () => {
    // Kapanmış gün pencere sonundan sınır payı kadar sonrasına kadar okunur.
    const dun = computeDay(input({ events: gece, asOf: at("07:15", YARIN) })).totals;
    expect(dun.gelis).toEqual(at("22:00"));
    expect(dun.cikis).toEqual(at("05:20", YARIN));
    expect(dun.mesaiSn).toBe(7 * H + 20 * M);
    expect(dun.tahminiCikis).toBe(false);

    const bugun = computeDay(input({ date: YARIN, events: gece, asOf: at("09:00", YARIN) }));
    expect(bugun.totals.gelis).toBeNull();
    expect(bugun.entries).toHaveLength(0);
    expect(bugun.totals.beklenenSn).toBe(9 * H);
  });

  it("ertesi gün tatilse orada tatil çalışması doğmaz; tatil gecesinin taşan kısmı tatilde sayılır", () => {
    const bugun = computeDay(input({ date: YARIN, calendar: tatil(YARIN), events: gece, asOf: at("09:00", YARIN) })).totals;
    expect(bugun.gunDurumu).toBe("TATIL");
    expect(bugun.gelis).toBeNull();
    expect(bugun.tatilCalismasiSn).toBe(0);

    const tatilGecesi = computeDay(input({ calendar: tatil(GUN), events: gece, asOf: at("07:15", YARIN) })).totals;
    expect(tatilGecesi.tatilCalismasiSn).toBe(7 * H + 20 * M);
  });

  it("gün sürerken sınırı aşan çalışma sürüyorsa yeni gün henüz başlamamıştır", () => {
    const suren = [ev("UNLOCK", "22:00"), ...nabiz(at("22:00"), at("05:40", YARIN))];
    const bugun = computeDay(input({ date: YARIN, events: suren, asOf: at("05:42", YARIN) })).totals;
    expect(bugun.gelis).toBeNull();
    const dun = computeDay(input({ events: suren, asOf: at("05:42", YARIN) })).totals;
    expect(dun.cikis).toEqual(at("05:42", YARIN));
  });

  it("03:00'te başlayıp süren çalışma sonraki günün gelişidir, önceki güne yazılmaz", () => {
    const erken = [ev("UNLOCK", "03:00", YARIN), ...nabiz(at("03:00", YARIN), at("10:00", YARIN)), ev("LOCK", "10:00", YARIN)];
    const events = [...normalDay, ...erken];
    const dun = computeDay(input({ events, asOf: at("07:15", YARIN) })).totals;
    expect(dun.gelis).toEqual(at("08:47"));
    expect(dun.cikis).toEqual(at("18:00"));
    const bugun = computeDay(input({ date: YARIN, events, asOf: at("12:00", YARIN) })).totals;
    expect(bugun.gelis).toEqual(at("03:00", YARIN));
    expect(bugun.cikis).toEqual(at("10:00", YARIN));
    expect(bugun.mesaiSn).toBe(7 * H);
  });

  it("sınırın iki yanında da 2 saatten uzun süren çalışma 05:00'te bölünür", () => {
    const uzun = [ev("UNLOCK", "01:00", YARIN), ...nabiz(at("01:00", YARIN), at("09:00", YARIN)), ev("LOCK", "09:00", YARIN)];
    const dun = computeDay(input({ events: uzun, asOf: at("07:15", YARIN) })).totals;
    expect(dun.gelis).toEqual(at("01:00", YARIN));
    expect(dun.cikis).toEqual(at("05:00", YARIN));
    expect(dun.devamEdiyor).toBe(false);
    const bugun = computeDay(input({ date: YARIN, events: uzun, asOf: at("12:00", YARIN) })).totals;
    expect(bugun.gelis).toEqual(at("05:00", YARIN));
    expect(bugun.cikis).toEqual(at("09:00", YARIN));
  });

  it("zamanlayıcı ertesi iş gününe taşınmaz; gece çalışmasının taşan kısmı göreve yazılır", () => {
    const timer = [{ taskId: "t1", zaman: at("22:05") }];
    const sabah = [ev("UNLOCK", "09:00", YARIN), ...nabiz(at("09:00", YARIN), at("12:00", YARIN)), ev("LOCK", "12:00", YARIN)];
    const events = [...gece, ...sabah];
    const dun = computeDay(input({ events, timer, asOf: at("07:15", YARIN) })).totals;
    expect(dun.gorevSn).toBe(7 * H + 15 * M);
    const bugun = computeDay(input({ date: YARIN, events, timer, asOf: at("13:00", YARIN) })).totals;
    expect(bugun.gelis).toEqual(at("09:00", YARIN));
    expect(bugun.gorevSn).toBe(0);
    expect(bugun.aktifSn).toBe(3 * H);
  });

  it("onaylı düzeltme sınırı kaymış günde etkin pencerede kalır", () => {
    const { totals } = computeDay(
      input({ date: YARIN, events: [...gece, ev("UNLOCK", "09:00", YARIN), ...nabiz(at("09:00", YARIN), at("12:00", YARIN)), ev("LOCK", "12:00", YARIN)], asOf: at("13:00", YARIN), mesaiDuzeltme: { gelis: at("05:10", YARIN), cikis: null } }),
    );
    expect(totals.gelis).toEqual(at("05:20", YARIN));
  });
});

describe("beklenen çalışma takvimi", () => {
  const window = businessDayWindow(GUN, TZ);

  it("hafta tatilinde çalışma beklenmez ve yapılan çalışma ayrı sayılır", () => {
    const cumartesi = "2026-12-05";
    const w = businessDayWindow(cumartesi, TZ);
    const calendar = dayCalendar(cumartesi, w, emp, [], [], []);
    expect(calendar.gunDurumu).toBe("HAFTA_TATILI");
    expect(calendar.beklenenMs).toBe(0);
    const { totals } = computeDay(
      input({
        date: cumartesi,
        calendar,
        lunch: null,
        events: [ev("UNLOCK", "10:00", cumartesi), ...[1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11].map((i) => ({ deviceId: "d1", tip: "HEARTBEAT" as const, zaman: new Date(at("10:00", cumartesi).getTime() + i * 5 * 60_000), officeId: 1 })), ev("LOCK", "11:00", cumartesi)],
      }),
    );
    expect(totals.tatilCalismasiSn).toBe(H);
  });

  it("yarım gün resmi tatilde 13:00'e kadar çalışma beklenir", () => {
    const c = dayCalendar(GUN, window, emp, [{ kapsam: "OGLEDEN_SONRA", baslangicSaati: null }], [], []);
    expect(c.gunDurumu).toBe("YARIM_GUN_TATIL");
    expect(c.beklenenMs).toBe(4 * H * 1000);
  });

  it("raporlu gün resmi tatile ve sahaya göre önceliklidir", () => {
    const c = dayCalendar(
      GUN,
      window,
      emp,
      [{ kapsam: "TAM", baslangicSaati: null }],
      [{ aralik: iv("00:00", "23:59"), birim: "GUN", ozelNitelikli: true }],
      [iv("09:00", "17:00")],
    );
    expect(c.gunDurumu).toBe("RAPORLU");
    expect(c.beklenenMs).toBe(0);
  });

  it("saatlik izin beklenen süreden düşülür", () => {
    const c = dayCalendar(GUN, window, emp, [], [{ aralik: iv("14:00", "16:00"), birim: "SAAT", ozelNitelikli: false }], []);
    expect(c.gunDurumu).toBe("SAATLIK_IZIN");
    expect(c.beklenenMs).toBe(7 * H * 1000);
  });

  it("izin yalnızca çalışma gününde izin günüdür; izindeki hafta tatili ve resmi tatil kendi durumunu korur", () => {
    // Cuma–Pazartesi tam gün izin.
    const izin = { aralik: { baslangic: at("05:00", "2026-12-04"), bitis: at("05:00", "2026-12-08") }, birim: "GUN" as const, ozelNitelikli: false };
    const gun = (d: string, holidays: { kapsam: "TAM" | "OGLEDEN_SONRA"; baslangicSaati: null }[] = []) =>
      dayCalendar(d, businessDayWindow(d, TZ), emp, holidays, [izin], []);
    expect(gun("2026-12-04").gunDurumu).toBe("IZIN");
    expect(gun("2026-12-05")).toMatchObject({ gunDurumu: "HAFTA_TATILI", beklenenMs: 0 });
    expect(gun("2026-12-06")).toMatchObject({ gunDurumu: "HAFTA_TATILI", beklenenMs: 0 });
    expect(gun("2026-12-07", [{ kapsam: "TAM", baslangicSaati: null }])).toMatchObject({ gunDurumu: "TATIL", beklenenMs: 0 });
    // Arifedeki tam gün izin izin günü görünür (bordro yarım gün sayar), çalışma beklenmez.
    expect(gun("2026-12-07", [{ kapsam: "OGLEDEN_SONRA", baslangicSaati: null }])).toMatchObject({ gunDurumu: "IZIN", beklenenMs: 0 });
    // Hafta sonuna denk gelen saatlik ya da yarım gün izin de hafta tatilini değiştirmez.
    const cumartesi = (birim: "SAAT" | "YARIM_GUN") =>
      dayCalendar("2026-12-05", businessDayWindow("2026-12-05", TZ), emp, [], [{ aralik: iv("10:00", "12:00"), birim, ozelNitelikli: false }], []).gunDurumu;
    expect(cumartesi("SAAT")).toBe("HAFTA_TATILI");
    expect(cumartesi("YARIM_GUN")).toBe("HAFTA_TATILI");
  });

  it("sağlık raporu da yalnızca çalışma gününde RAPORLU: rapordaki hafta sonu olağan izindeki gibi görünür", () => {
    // Raporlu gün yetkisi olmayana IZIN görünür; hafta sonu RAPORLU kalsaydı rapor olağan izinden ayırt edilirdi.
    const rapor = { aralik: { baslangic: at("05:00", "2026-12-04"), bitis: at("05:00", "2026-12-08") }, birim: "GUN" as const, ozelNitelikli: true };
    const gun = (d: string) => dayCalendar(d, businessDayWindow(d, TZ), emp, [], [rapor], []);
    expect(gun("2026-12-04").gunDurumu).toBe("RAPORLU");
    expect(gun("2026-12-05")).toMatchObject({ gunDurumu: "HAFTA_TATILI", beklenenMs: 0 });
    expect(gun("2026-12-07").gunDurumu).toBe("RAPORLU");
  });
});

describe("kişisel cihaz toplama penceresi", () => {
  const window = businessDayWindow(GUN, TZ);
  const cal = (holidays: { kapsam: "TAM" | "OGLEDEN_SONRA"; baslangicSaati: null }[] = []) =>
    dayCalendar(GUN, window, emp, holidays, [], []);

  it("mesaiden 1 saat önce başlar, 2 saat sonra biter", () => {
    expect(personalWindow(GUN, emp, cal())).toEqual(iv("08:00", "20:00"));
  });

  it("mesai girilmemişse 09:00–18:00 varsayılır", () => {
    expect(personalWindow(GUN, { ...emp, mesaiBaslangic: null, mesaiBitis: null }, cal())).toEqual(iv("08:00", "20:00"));
  });

  it("tam gün tatil, izin ve hafta tatilinde pencere açılmaz; yarım gün tatilde açılır", () => {
    expect(personalWindow(GUN, emp, cal([{ kapsam: "TAM", baslangicSaati: null }]))).toBeNull();
    expect(personalWindow(GUN, emp, cal([{ kapsam: "OGLEDEN_SONRA", baslangicSaati: null }]))).not.toBeNull();
    const izin = dayCalendar(GUN, window, emp, [], [{ aralik: window, birim: "GUN", ozelNitelikli: false }], []);
    expect(personalWindow(GUN, emp, izin)).toBeNull();
    const cumartesi = "2026-12-05";
    const c = dayCalendar(cumartesi, businessDayWindow(cumartesi, TZ), emp, [], [], []);
    expect(personalWindow(cumartesi, emp, c)).toBeNull();
  });
});

describe("Güne başla / Günü kapat", () => {
  const day = businessDayWindow(GUN, TZ);
  const base = iv("08:00", "20:00");

  it("Günü kapat sonrası toplanmaz, Güne başla mesai dışında da açar", () => {
    expect(applyOverrides(base, day, [{ tur: "KAPAT", zaman: at("17:30") }])).toEqual([iv("08:00", "17:30")]);
    expect(applyOverrides(null, day, [{ tur: "BASLAT", zaman: at("21:00") }])).toEqual([{ baslangic: at("21:00"), bitis: day.bitis }]);
  });

  it("aynı gün kapatıp yeniden başlatmak sırayla uygulanır", () => {
    const w = applyOverrides(base, day, [
      { tur: "BASLAT", zaman: at("22:00") },
      { tur: "KAPAT", zaman: at("17:00") },
    ]);
    expect(w).toEqual([iv("08:00", "17:00"), { baslangic: at("22:00"), bitis: day.bitis }]);
  });
});

describe("yıllık izin hak edişi (İş Kanunu m.53)", () => {
  it("kıdeme göre 14 / 20 / 26 gün", () => {
    expect([1, 5, 6, 14, 15, 30].map((y) => entitlementDays(y, 35))).toEqual([14, 14, 20, 20, 26, 26]);
  });

  it("18 yaş ve altı ile 50 yaş ve üstü en az 20 gün", () => {
    expect(entitlementDays(1, 18)).toBe(20);
    expect(entitlementDays(2, 50)).toBe(20);
    expect(entitlementDays(20, 55)).toBe(26);
    expect(entitlementDays(1, 19)).toBe(14);
  });

  it("işe girişten bugüne her yıl dönümü bir hak ediş; ayrılıştan sonrası yok", () => {
    const a = accruals("2019-03-15", "1975-03-20", "2026-12-01");
    expect(a.map((x) => x.tarih)).toEqual(["2020-03-15", "2021-03-15", "2022-03-15", "2023-03-15", "2024-03-15", "2025-03-15", "2026-03-15"]);
    // 6. kıdem yılından (2025) itibaren 20 gün.
    expect(a.map((x) => x.gun)).toEqual([14, 14, 14, 14, 14, 20, 20]);
    expect(accruals("2019-03-15", null, "2026-12-01", "2021-06-01")).toHaveLength(2);
    expect(accruals("2024-02-29", null, "2026-12-01").map((x) => x.tarih)).toEqual(["2025-02-28", "2026-02-28"]);
  });
});
