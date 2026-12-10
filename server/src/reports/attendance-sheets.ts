/**
 * Kişi başına geliş-çıkış çizelgesi (puantaj dosyaları, 10 Aralık 2026 kararı): istenen tarih aralığında her
 * çalışan için ayrı bir Excel dosyası; her gün bir satır, geliş ve çıkış saati çalışanın yerel saatiyle.
 * Kaynak bordroyla aynıdır: kapanmış günlerin özetleri (`daily_summaries`, onaylı düzeltmeler işlenmiş). Kişi
 * kümesi de bordrodakidir: etkin tam zamanlılar ve aralıkta kaydı olan herkes; serbest uzman ve pazarlamacının
 * puantajı olmaz. Yetki rota düzeyinde denetlenir (İK ya da muhasebe).
 */
import { sql } from "drizzle-orm";
import type { AttendanceSheetsResponse, DayStatus, Preferences } from "@gtts/api";
import { queryRows, type Db } from "../db/client.js";
import { addDays, businessDayOf } from "../compute/tz.js";
import { xlsx, zip, type Sayfa } from "./xlsx.js";

type Kisi = AttendanceSheetsResponse["kisiler"][number];

export async function attendanceSheets(
  db: Db,
  q: { from: string; to: string; ofis?: string | undefined; kisi?: string | undefined },
  now: Date,
): Promise<AttendanceSheetsResponse> {
  const { from, to } = q;
  const kisiler = await queryRows<{ id: string; crm_personel_id: string; ad_soyad: string | null; ofis: string | null; saat_dilimi: string }>(
    db,
    sql`SELECT e.id, e.crm_personel_id, e.ad_soyad, o.ad AS ofis, e.saat_dilimi
        FROM employees e LEFT JOIN offices o ON o.id = e.office_id
        WHERE (${q.ofis ?? null}::text IS NULL OR o.kod = ${q.ofis ?? null})
          AND (${q.kisi ?? null}::uuid IS NULL OR e.id = ${q.kisi ?? null}::uuid)
          AND ((e.aktif AND e.calisma_turu = 'TAM_ZAMANLI' AND (e.ise_giris IS NULL OR e.ise_giris <= ${to}::date))
               OR EXISTS (SELECT 1 FROM daily_summaries s WHERE s.employee_id = e.id AND s.is_gunu BETWEEN ${from}::date AND ${to}::date))
        ORDER BY e.ad_soyad NULLS LAST, e.crm_personel_id`,
  );
  const ids = kisiler.map((k) => k.id);
  if (ids.length === 0) return { from, to, kesin: false, kisiler: [] };
  const [gunler, [kuyruk]] = await Promise.all([
    queryRows<{ employee_id: string; is_gunu: string; gun_durumu: DayStatus; gelis: Date | null; cikis: Date | null; tahmini_cikis: boolean | null; beklenen_sn: number | null }>(
      db,
      sql`SELECT employee_id, is_gunu::text, gun_durumu, gelis, cikis, tahmini_cikis, beklenen_sn
          FROM daily_summaries
          WHERE employee_id = ANY(${sql.param(ids)}::uuid[]) AND is_gunu BETWEEN ${from}::date AND ${to}::date`,
    ),
    queryRows<{ n: number }>(
      db,
      sql`SELECT count(*)::int AS n FROM recompute_queue
          WHERE employee_id = ANY(${sql.param(ids)}::uuid[]) AND is_gunu BETWEEN ${from}::date AND ${to}::date`,
    ),
  ]);
  const ozet = new Map(gunler.map((g) => [`${g.employee_id}|${g.is_gunu}`, g]));
  const tarihler: string[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) tarihler.push(d);
  // Aralık, en geç gün (UTC-12) de 05:00'te kapandıktan ve kuyruk boşaldıktan sonra kesinleşir.
  const kesin = businessDayOf(now, "Etc/GMT+12") > to && (kuyruk?.n ?? 0) === 0;
  return {
    from,
    to,
    kesin,
    kisiler: kisiler.map((k) => ({
      employee_id: k.id,
      crm_personel_id: k.crm_personel_id,
      ad_soyad: k.ad_soyad,
      ofis: k.ofis,
      saat_dilimi: k.saat_dilimi,
      gunler: tarihler.map((tarih) => {
        const g = ozet.get(`${k.id}|${tarih}`);
        return {
          tarih,
          gun_durumu: g?.gun_durumu ?? null,
          gelis: g?.gelis?.toISOString() ?? null,
          cikis: g?.cikis?.toISOString() ?? null,
          tahmini_cikis: g?.tahmini_cikis ?? false,
          gelmedi: !!g && g.gun_durumu === "NORMAL" && g.gelis === null && (g.beklenen_sn ?? 0) > 0,
        };
      }),
    })),
  };
}

// ───────────── Excel ─────────────

const METIN = {
  tr: {
    tarih: "Tarih", gun: "Gün", gelis: "Geliş", cikis: "Çıkış", aciklama: "Açıklama", ofis: "Ofis",
    gelmedi: "Gelmedi", tahmini: "çıkış tahmini (son etkinlikten)", kayitYok: "Kayıt yok", surmekte: "Gün henüz kapanmadı",
    kesinDegil: "Aralığın bazı günleri henüz kapanmadı ya da yeniden hesaplanıyor; değerler değişebilir.",
    durum: {
      RAPORLU: "Raporlu", TATIL: "Resmi tatil", IZIN: "İzinli", YARIM_GUN_TATIL: "Yarım gün tatil", YARIM_GUN_IZIN: "Yarım gün izin",
      SAATLIK_IZIN: "Saatlik izin", SAHA: "Saha", HAFTA_TATILI: "Hafta tatili", NORMAL: "",
    } satisfies Record<DayStatus, string>,
  },
  en: {
    tarih: "Date", gun: "Day", gelis: "Arrival", cikis: "Departure", aciklama: "Note", ofis: "Office",
    gelmedi: "Absent", tahmini: "departure estimated (from last activity)", kayitYok: "No record", surmekte: "Day not closed yet",
    kesinDegil: "Some days in the range are not closed yet or are being recalculated; values may change.",
    durum: {
      RAPORLU: "Sick leave", TATIL: "Public holiday", IZIN: "On leave", YARIM_GUN_TATIL: "Half-day holiday", YARIM_GUN_IZIN: "Half-day leave",
      SAATLIK_IZIN: "Hourly leave", SAHA: "Field", HAFTA_TATILI: "Weekend", NORMAL: "",
    } satisfies Record<DayStatus, string>,
  },
} as const;

/** Bir kişinin çizelgesi: üstte ad, sicil, ofis ve aralık; her gün bir satır. */
export function attendanceSheet(
  k: Kisi,
  r: Pick<AttendanceSheetsResponse, "from" | "to" | "kesin">,
  tercih: Pick<Preferences, "dil" | "bolge">,
  now: Date,
): Sayfa {
  const m = METIN[tercih.dil];
  const tarihB = new Intl.DateTimeFormat(tercih.bolge, { day: "2-digit", month: "2-digit", year: "numeric", timeZone: "UTC" });
  const gunB = new Intl.DateTimeFormat(tercih.dil === "en" ? "en-GB" : "tr-TR", { weekday: "long", timeZone: "UTC" });
  const saatB = new Intl.DateTimeFormat("en-GB", { timeZone: k.saat_dilimi, hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  const gunuB = new Intl.DateTimeFormat("sv-SE", { timeZone: k.saat_dilimi });
  const ogle = (d: string) => new Date(`${d}T12:00:00Z`);
  // Gece yarısını geçen çıkış (iş günü 05:00'te biter) ertesi güne düşer: "01:30 (+1)".
  const saat = (iso: string | null, tarih: string) => {
    if (iso === null) return null;
    const d = new Date(iso);
    return gunuB.format(d) > tarih ? `${saatB.format(d)} (+1)` : saatB.format(d);
  };
  const bugun = businessDayOf(now, k.saat_dilimi);
  return {
    ad: k.ad_soyad ?? k.crm_personel_id,
    ust: [
      `${k.ad_soyad ?? "—"} (${k.crm_personel_id})`,
      ...(k.ofis ? [`${m.ofis}: ${k.ofis}`] : []),
      `${tarihB.format(ogle(r.from))} – ${tarihB.format(ogle(r.to))}`,
      ...(r.kesin ? [] : [m.kesinDegil]),
    ],
    basliklar: [m.tarih, m.gun, m.gelis, m.cikis, m.aciklama],
    bicimler: [null, null, null, null, null],
    satirlar: k.gunler.map((g) => {
      const not =
        g.gun_durumu === null
          ? g.tarih >= bugun ? m.surmekte : m.kayitYok
          : [g.gelmedi ? m.gelmedi : m.durum[g.gun_durumu], g.tahmini_cikis && g.cikis ? m.tahmini : ""].filter(Boolean).join(" · ");
      return [tarihB.format(ogle(g.tarih)), gunB.format(ogle(g.tarih)), saat(g.gelis, g.tarih), saat(g.cikis, g.tarih), not || null];
    }),
  };
}

/** ZIP içindeki dosya adı: Windows'ta geçersiz karakterler atılır; aynı ad ikinci kez gelirse sona sayı eklenir. */
function dosyaAdi(k: Kisi, kullanilan: Set<string>): string {
  // eslint-disable-next-line no-control-regex
  const temiz = (s: string) => s.replace(/[\\/:*?"<>|\u0000-\u001F]/g, " ").replace(/\s+/g, " ").trim();
  const kok = temiz(`${k.ad_soyad ?? ""} (${k.crm_personel_id})`.trim()).slice(0, 100) || "kisi";
  let ad = `${kok}.xlsx`;
  for (let i = 2; kullanilan.has(ad.toLocaleLowerCase("tr")); i++) ad = `${kok} ${i}.xlsx`;
  kullanilan.add(ad.toLocaleLowerCase("tr"));
  return ad;
}

/** Her kişi için ayrı bir Excel dosyası, hepsi tek ZIP'te; dosya tarihi indirenin yerel saatiyle şimdi. */
export function attendanceZip(r: AttendanceSheetsResponse, tercih: Pick<Preferences, "dil" | "bolge">, now: Date, saatDilimi: string): Buffer {
  const kullanilan = new Set<string>();
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", { timeZone: saatDilimi, year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", hourCycle: "h23" })
      .formatToParts(now)
      .map((x) => [x.type, Number(x.value)]),
  );
  const tarih = { yil: p.year!, ay: p.month!, gun: p.day!, saat: p.hour!, dakika: p.minute! };
  return zip(r.kisiler.map((k): [string, Buffer] => [dosyaAdi(k, kullanilan), xlsx([attendanceSheet(k, r, tercih, now)])]), tarih);
}
