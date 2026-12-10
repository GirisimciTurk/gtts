/**
 * CRM raporları. Şartname v2 → CRM ekranları; API uç noktaları → CRM.
 *
 * - `GET /crm-reports/payroll?ay=&ofis=&format=&gorunum=`: aylık bordro çıktısı; yalnızca İK ve
 *   muhasebe. Kişi bazında günlük geliş/çıkış, net çalışma, açıklanmamış süre (bilgi olarak, ayrı
 *   sütunda), haftalık 45 saati aşan süre ve tatilde çalışma. Kaynak kapanmış günlerin özetleridir
 *   (`daily_summaries`); süren gün yer almaz. Haftalık fazla çalışma Pazartesi–Pazar haftası üzerinden
 *   hesaplanır ve haftanın bittiği ayın çıktısına yazılır (yalnızca Türkiye'deki çalışanlar). CSV
 *   Excel'in açabileceği biçimdedir (UTF-8 BOM, `;` ayırıcı); XLSX iki sayfalıdır (özet, günlük; sayılar
 *   biçimli hücre). Başlıklar isteyenin Ayarlar'daki diline, CSV sayıları bölge biçimine uyar. Her çıktı denetim kaydına yazılır.
 * - `GET /crm-reports/attendance-sheets?from=&to=&ofis=&kisi=&format=`: kişi başına geliş-çıkış çizelgesi;
 *   yalnızca İK ve muhasebe. `format=xlsx` her kişi için ayrı Excel dosyası üretir, hepsini tek ZIP'te verir;
 *   `kisi` ile yalnızca o kişinin Excel dosyası iner (ayrıntı: `reports/attendance-sheets.ts`).
 * - `GET /crm-reports/time-by?boyut=&from=&to=&birim=&format=`: birimlere harcanan zaman (müşteri, proje,
 *   departman, iş türü) ve dönemsel eğilim; yalnızca yöneticiler, yalnızca kendi alt birimleri
 *   (ayrıntı: `reports/time-by.ts`). CSV ve XLSX bordro çıktısıyla aynı kurallarla yazılır.
 * - `GET /crm-reports/customers/{musteri}?birim=`: CRM müşteri kartındaki zaman sekmesi (bu ay ve toplam
 *   süre, en çok zaman alan görevler, saha ziyaretleri); aynı yetki ve kapsamla.
 * - `GET /crm-reports/meeting-load?from=&to=&birim=&format=&gorunum=`: toplantı yükü; kişi ve ekip başına
 *   haftalık toplantı saati ve net çalışmaya oranı; aynı yetki ve kapsamla (ayrıntı: `reports/meeting-load.ts`).
 */
import { sql } from "drizzle-orm";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { AttendanceSheetsQuery, AttendanceSheetsResponse, CustomerTimeParams, CustomerTimeQuery, CustomerTimeResponse, ErrorResponse, MeetingLoadQuery, MeetingLoadResponse, PayrollQuery, PayrollResponse, TimeByQuery, TimeByResponse, type DayStatus, type PayrollEmployee, type Preferences } from "@gtts/api";
import { queryRows, type Db } from "../db/client.js";
import { requireUser, type AuthUser, type UserAuthOptions } from "../auth/user-token.js";
import { HttpError } from "../http-error.js";
import { audit } from "../audit.js";
import { WEEKLY_LIMIT_SN } from "../compute/exceptions.js";
import { overtimeDecisions, weekApproval } from "./overtime.js";
import { addDays, businessDayOf } from "../compute/tz.js";
import { halfDayHolidaySql } from "../compute/holidays.js";
import { loadPreferences } from "../preferences.js";
import { xlsx, type Sayfa } from "../reports/xlsx.js";
import { csv } from "../reports/csv.js";
import { checkRange, customerTime, timeBy, timeByScope, timeBySheet } from "../reports/time-by.js";
import { meetingLoad, meetingLoadSheet } from "../reports/meeting-load.js";
import { attendanceSheet, attendanceSheets, attendanceZip } from "../reports/attendance-sheets.js";

const errors = { 400: ErrorResponse, 401: ErrorResponse, 403: ErrorResponse, 404: ErrorResponse, 503: ErrorResponse };
const security = [{ crmKullanici: [] }];

const canSeePayroll = (u: AuthUser) => u.roller.has("IK") || u.roller.has("MUHASEBE");

type SummaryRow = {
  employee_id: string;
  is_gunu: string;
  gun_durumu: DayStatus;
  gelis: Date | null;
  cikis: Date | null;
  tahmini_cikis: boolean | null;
  net_calisma_sn: number | null;
  beklenen_sn: number | null;
  tatil_calismasi_sn: number | null;
  aciklanmamis_sn: number | null;
  gunluk_sinir_asildi: boolean;
  /** Arifeye denk gelen tam gün izin: yarım gün sayılır. */
  yarim_tatil: boolean;
  /** Gün sağlık raporu içinde (hafta tatili ve resmi tatil dahil; gün durumu yalnızca çalışma gününde RAPORLU). */
  raporlu: boolean;
};

/** İzinli gün payı: tam gün izin 1 (arifede 0,5), yarım gün izin 0,5; hafta tatili ve resmi tatil izin sayılmaz. */
const izinPayi = (r: SummaryRow) => (r.gun_durumu === "IZIN" ? (r.yarim_tatil ? 0.5 : 1) : r.gun_durumu === "YARIM_GUN_IZIN" ? 0.5 : 0);

/**
 * Ayın bordrosu (JSON biçimi). Uygulama rolüyle okunur: İK'nın genel görünümü (`mesai_ozetleri`)
 * açıklanmamış süreyi içermez, bordro ise onu bilgi sütunu olarak ister. Yetki rota düzeyinde
 * denetlenir (İK ya da muhasebe) ve yalnızca aşağıdaki bordro kolonları okunur.
 */
export async function payroll(db: Db, ay: string, ofis: string | undefined, now: Date): Promise<PayrollResponse> {
  const ilk = `${ay}-01`;
  const son = addDays(addDays(ilk, 31).slice(0, 8) + "01", -1);
  const kisiler = await queryRows<{ id: string; crm_personel_id: string; ad_soyad: string | null; ofis: string | null; saat_dilimi: string; ulke: string }>(
    db,
    sql`SELECT e.id, e.crm_personel_id, e.ad_soyad, o.ad AS ofis, e.saat_dilimi, e.ulke
        FROM employees e LEFT JOIN offices o ON o.id = e.office_id
        WHERE (${ofis ?? null}::text IS NULL OR o.kod = ${ofis ?? null})
          -- Serbest uzmanın puantajı olmaz (hakedişi ayrı); türü ay içinde değişenin tam zamanlı günleri yine girer.
          AND ((e.aktif AND e.calisma_turu = 'TAM_ZAMANLI' AND (e.ise_giris IS NULL OR e.ise_giris <= ${son}::date))
               OR EXISTS (SELECT 1 FROM daily_summaries s WHERE s.employee_id = e.id AND s.is_gunu BETWEEN ${ilk}::date AND ${son}::date))
        ORDER BY e.ad_soyad NULLS LAST, e.crm_personel_id`,
  );
  const ids = kisiler.map((k) => k.id);
  if (ids.length === 0) return { ay, kesin: false, kisiler: [] };
  const [gunler, haftalar, [kuyruk], kararlar] = await Promise.all([
    queryRows<SummaryRow>(
      db,
      sql`SELECT s.employee_id, s.is_gunu::text, s.gun_durumu, s.gelis, s.cikis, s.tahmini_cikis, s.net_calisma_sn, s.beklenen_sn,
                 s.tatil_calismasi_sn, s.aciklanmamis_sn, s.gunluk_sinir_asildi,
                 (s.gun_durumu = 'IZIN' AND ${halfDayHolidaySql(sql`s.is_gunu`, "e")}) AS yarim_tatil,
                 (s.gun_durumu = 'RAPORLU' OR EXISTS (
                   SELECT 1 FROM leave_requests r JOIN leave_types t ON t.id = r.leave_type_id
                   WHERE r.employee_id = s.employee_id AND t.ozel_nitelikli AND r.durum IN ('ONAYLANDI', 'BEKLIYOR')
                     AND r.baslangic < ((s.is_gunu + 1) + time '05:00') AT TIME ZONE e.saat_dilimi
                     AND r.bitis > (s.is_gunu + time '05:00') AT TIME ZONE e.saat_dilimi)) AS raporlu
          FROM daily_summaries s JOIN employees e ON e.id = s.employee_id
          WHERE s.employee_id = ANY(${sql.param(ids)}::uuid[]) AND s.is_gunu BETWEEN ${ilk}::date AND ${son}::date
          ORDER BY s.is_gunu`,
    ),
    queryRows<{ employee_id: string; hafta: string; net: string }>(
      db,
      sql`SELECT employee_id, hafta::text, net FROM (
            SELECT employee_id, date_trunc('week', is_gunu)::date AS hafta, sum(coalesce(net_calisma_sn, 0)) AS net
            FROM daily_summaries
            WHERE employee_id = ANY(${sql.param(ids)}::uuid[])
              AND is_gunu >= date_trunc('week', ${ilk}::date) AND is_gunu <= ${son}::date
            GROUP BY 1, 2) h
          WHERE hafta + 6 BETWEEN ${ilk}::date AND ${son}::date
          ORDER BY hafta`,
    ),
    queryRows<{ n: number }>(
      db,
      sql`SELECT count(*)::int AS n FROM recompute_queue
          WHERE employee_id = ANY(${sql.param(ids)}::uuid[]) AND is_gunu BETWEEN ${ilk}::date AND ${son}::date`,
    ),
    overtimeDecisions(db, ids, ilk, son),
  ]);
  // Ay, en geç gün (UTC-12) de 05:00'te kapandıktan ve kuyruk boşaldıktan sonra kesinleşir.
  const kesin = businessDayOf(now, "Etc/GMT+12") > son && (kuyruk?.n ?? 0) === 0;

  const out: PayrollEmployee[] = kisiler.map((k) => {
    const g = gunler.filter((r) => r.employee_id === k.id);
    const kuralVar = k.ulke === "TR";
    const h = kuralVar
      ? haftalar
          .filter((r) => r.employee_id === k.id)
          .map((r) => {
            const fazla_sn = Math.max(0, Number(r.net) - WEEKLY_LIMIT_SN);
            return { hafta_baslangic: r.hafta, net_calisma_sn: Number(r.net), fazla_sn, ...weekApproval(fazla_sn, kararlar.get(`${k.id}|${r.hafta}`)) };
          })
      : [];
    const sum = (f: (r: SummaryRow) => number | null) => g.reduce((s, r) => s + (f(r) ?? 0), 0);
    return {
      employee_id: k.id,
      crm_personel_id: k.crm_personel_id,
      ad_soyad: k.ad_soyad,
      ofis: k.ofis,
      saat_dilimi: k.saat_dilimi,
      gunler: g.map((r) => ({
        tarih: r.is_gunu,
        gun_durumu: r.gun_durumu,
        gelis: r.gelis?.toISOString() ?? null,
        cikis: r.cikis?.toISOString() ?? null,
        tahmini_cikis: r.tahmini_cikis ?? false,
        net_calisma_sn: r.net_calisma_sn ?? 0,
        beklenen_sn: r.beklenen_sn ?? 0,
        tatil_calismasi_sn: r.tatil_calismasi_sn ?? 0,
        aciklanmamis_sn: r.aciklanmamis_sn ?? 0,
        gunluk_sinir_asildi: r.gunluk_sinir_asildi,
      })),
      haftalar: h,
      toplam: {
        calisilan_gun: g.filter((r) => r.gelis !== null).length,
        net_calisma_sn: sum((r) => r.net_calisma_sn),
        beklenen_sn: sum((r) => r.beklenen_sn),
        haftalik_fazla_sn: kuralVar ? h.reduce((s, w) => s + w.fazla_sn, 0) : null,
        onayli_fazla_sn: kuralVar ? h.reduce((s, w) => s + (w.onayli_fazla_sn ?? 0), 0) : null,
        onay_bekleyen_hafta: h.filter((w) => w.onay_bekliyor).length,
        tatil_calismasi_sn: sum((r) => r.tatil_calismasi_sn),
        aciklanmamis_sn: sum((r) => r.aciklanmamis_sn),
        izin_gun: g.reduce((n, r) => n + izinPayi(r), 0),
        // Sağlık raporu takvim günüyle: rapordaki hafta tatili ve resmi tatil de raporlu gündür.
        raporlu_gun: g.filter((r) => r.raporlu).length,
        devamsiz_gun: g.filter((r) => r.gelis === null && (r.beklenen_sn ?? 0) > 0 && r.gun_durumu === "NORMAL").length,
      },
    };
  });
  return { ay, kesin, kisiler: out };
}

// ───────────── CSV ve XLSX ─────────────

const BASLIK = {
  tr: {
    sicil: "Sicil no", ad: "Ad soyad", ofis: "Ofis", tarih: "Tarih", durum: "Gün durumu", gelis: "Geliş", cikis: "Çıkış",
    tahmini: "Çıkış tahmini", gun: "Çalışılan gün", net: "Net çalışma (sa)", beklenen: "Beklenen (sa)",
    fazla: "Haftalık 45 saati aşan (sa)", onayli: "Onaylı fazla çalışma (sa)", tatil: "Tatilde çalışma (sa)", izin: "İzinli gün", rapor: "Raporlu gün",
    devamsiz: "Devamsız gün", aciklanmamis: "Açıklanmamış (sa, bilgi)", sinir: "11 saat aşıldı", evet: "evet",
    ozet: "Özet", gunluk: "Günlük",
  },
  en: {
    sicil: "Employee no", ad: "Name", ofis: "Office", tarih: "Date", durum: "Day status", gelis: "Arrival", cikis: "Departure",
    tahmini: "Departure estimated", gun: "Days worked", net: "Net work (h)", beklenen: "Expected (h)",
    fazla: "Over 45 h/week (h)", onayli: "Approved overtime (h)", tatil: "Holiday work (h)", izin: "Leave days", rapor: "Sick days",
    devamsiz: "Absent days", aciklanmamis: "Unexplained (h, info)", sinir: "Over 11 h", evet: "yes",
    ozet: "Summary", gunluk: "Daily",
  },
} as const;

/** Bordro tablosu: saatler sayı (saat cinsinden), geliş-çıkış çalışanın yerel saatiyle metin. */
export function payrollSheet(r: PayrollResponse, gorunum: "ozet" | "gunluk", dil: Preferences["dil"]): Sayfa {
  const b = BASLIK[dil];
  const saat = (sn: number | null) => (sn === null ? null : Math.round((sn / 3600) * 100) / 100);
  const yerel = (iso: string | null, tz: string) =>
    iso === null ? null : new Intl.DateTimeFormat("sv-SE", { timeZone: tz, dateStyle: "short", timeStyle: "short" }).format(new Date(iso));
  if (gorunum === "ozet") {
    return {
      ad: b.ozet,
      basliklar: [b.sicil, b.ad, b.ofis, b.gun, b.net, b.beklenen, b.fazla, b.onayli, b.tatil, b.izin, b.rapor, b.devamsiz, b.aciklanmamis],
      bicimler: [null, null, null, "tam", "iki", "iki", "iki", "iki", "iki", "bir", "tam", "tam", "iki"],
      satirlar: r.kisiler.map((k) => {
        const t = k.toplam;
        return [k.crm_personel_id, k.ad_soyad, k.ofis, t.calisilan_gun, saat(t.net_calisma_sn), saat(t.beklenen_sn), saat(t.haftalik_fazla_sn),
          saat(t.onayli_fazla_sn), saat(t.tatil_calismasi_sn), t.izin_gun, t.raporlu_gun, t.devamsiz_gun, saat(t.aciklanmamis_sn)];
      }),
    };
  }
  return {
    ad: b.gunluk,
    basliklar: [b.sicil, b.ad, b.tarih, b.durum, b.gelis, b.cikis, b.tahmini, b.net, b.beklenen, b.tatil, b.sinir, b.aciklanmamis],
    bicimler: [null, null, null, null, null, null, null, "iki", "iki", "iki", null, "iki"],
    satirlar: r.kisiler.flatMap((k) =>
      k.gunler.map((g) => [k.crm_personel_id, k.ad_soyad, g.tarih, g.gun_durumu, yerel(g.gelis, k.saat_dilimi), yerel(g.cikis, k.saat_dilimi),
        g.tahmini_cikis ? b.evet : null, saat(g.net_calisma_sn), saat(g.beklenen_sn), saat(g.tatil_calismasi_sn),
        g.gunluk_sinir_asildi ? b.evet : null, saat(g.aciklanmamis_sn)]),
    ),
  };
}


/** Yöneticinin görebildiği birimler; yönetici değilse ya da birim kapsam dışındaysa 403. */
async function managerScope(db: Db, user: AuthUser, birim: string | undefined): Promise<string[]> {
  const kapsam = await timeByScope(db, user.employeeId, birim);
  if (kapsam === "yonetici-degil") throw new HttpError(403, "Bu raporu yalnızca yöneticiler alır");
  if (kapsam === "birim-disinda") throw new HttpError(403, "Bu birim yönettiğiniz birimler arasında değil");
  return kapsam;
}

export const XLSX_TURU = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

export const reportRoutes = (db: Db, auth: UserAuthOptions | null): FastifyPluginAsyncZod =>
  async function (app) {
    app.addHook("preHandler", requireUser(db, auth));

    app.get(
      "/crm-reports/payroll",
      {
        schema: {
          tags: ["raporlar"],
          summary: "Aylık bordro çıktısı (yalnızca İK ve muhasebe; format=csv ya da xlsx ile dosya)",
          security,
          querystring: PayrollQuery,
          response: { 200: PayrollResponse, ...errors },
        },
      },
      async (req, reply) => {
        const user = req.authUser!;
        if (!canSeePayroll(user)) throw new HttpError(403, "Bordro çıktısını yalnızca İK ve muhasebe alır");
        const now = new Date();
        const { ay, ofis, format, gorunum } = req.query;
        if (ay > businessDayOf(now, user.saatDilimi).slice(0, 7)) throw new HttpError(400, "Gelecek bir ay sorgulanamaz");
        if (ofis) {
          const [o] = await queryRows<{ id: number }>(db, sql`SELECT id FROM offices WHERE kod = ${ofis}`);
          if (!o) throw new HttpError(404, `Ofis bulunamadı: ${ofis}`);
        }
        const sonuc = await payroll(db, ay, ofis, now);
        await audit(db, user.employeeId, "BORDRO_CIKTISI", ay, { ofis: ofis ?? null, format, gorunum, kisi: sonuc.kisiler.length });
        if (format === "json") return sonuc;
        const tercih = (await loadPreferences(db, [user.employeeId])).get(user.employeeId) ?? { dil: "tr" as const, bolge: "tr-TR" as const };
        const kok = `bordro-${ay}${ofis ? `-${ofis}` : ""}`;
        if (format === "xlsx") {
          // Excel dosyasında iki sayfa: kişi başına özet ve gün başına satırlar.
          const dosya = xlsx([payrollSheet(sonuc, "ozet", tercih.dil), payrollSheet(sonuc, "gunluk", tercih.dil)]);
          return reply
            .type(XLSX_TURU)
            .header("content-disposition", `attachment; filename="${kok}.xlsx"`)
            .send(dosya as unknown as PayrollResponse);
        }
        return reply
          .type("text/csv; charset=utf-8")
          .header("content-disposition", `attachment; filename="${kok}${gorunum === "gunluk" ? "-gunluk" : ""}.csv"`)
          .serializer((p: unknown) => p as string)
          .send(csv(payrollSheet(sonuc, gorunum, tercih.dil), tercih.bolge) as unknown as PayrollResponse);
      },
    );

    app.get(
      "/crm-reports/attendance-sheets",
      {
        schema: {
          tags: ["raporlar"],
          summary: "Kişi başına geliş-çıkış çizelgesi (yalnızca İK ve muhasebe; format=xlsx: her kişi için ayrı Excel, hepsi ZIP'te; kisi ile tek Excel)",
          security,
          querystring: AttendanceSheetsQuery,
          response: { 200: AttendanceSheetsResponse, ...errors },
        },
      },
      async (req, reply) => {
        const user = req.authUser!;
        if (!canSeePayroll(user)) throw new HttpError(403, "Puantaj dosyalarını yalnızca İK ve muhasebe alır");
        const now = new Date();
        const { from, to, ofis, kisi, format } = req.query;
        checkRange(from, to);
        if (to > businessDayOf(now, user.saatDilimi)) throw new HttpError(400, "Gelecek bir tarih sorgulanamaz");
        if (ofis) {
          const [o] = await queryRows<{ id: number }>(db, sql`SELECT id FROM offices WHERE kod = ${ofis}`);
          if (!o) throw new HttpError(404, `Ofis bulunamadı: ${ofis}`);
        }
        const sonuc = await attendanceSheets(db, { from, to, ofis, kisi }, now);
        if (kisi && sonuc.kisiler.length === 0) throw new HttpError(404, "Kişi bulunamadı ya da bu aralıkta puantajı yok");
        await audit(db, user.employeeId, "PUANTAJ_DOSYALARI", `${from}/${to}`, { ofis: ofis ?? null, kisi: kisi ?? null, format, kisi_sayisi: sonuc.kisiler.length });
        if (format === "json") return sonuc;
        if (sonuc.kisiler.length === 0) throw new HttpError(404, "Bu aralıkta puantajı olan kimse yok");
        const tercih = (await loadPreferences(db, [user.employeeId])).get(user.employeeId) ?? { dil: "tr" as const, bolge: "tr-TR" as const };
        // Başlıktaki ad ASCII kalır (panel onu okur); Türkçe ad filename* ile de verilir.
        const ascii = (s: string) => s.replace(/[^A-Za-z0-9_.-]+/g, "-").replace(/^-+|-+$/g, "");
        if (kisi) {
          const k = sonuc.kisiler[0]!;
          const ad = `puantaj-${ascii(k.crm_personel_id) || "kisi"}-${from}_${to}.xlsx`;
          const tamAd = `${k.ad_soyad ?? k.crm_personel_id} ${from}_${to}.xlsx`;
          return reply
            .type(XLSX_TURU)
            .header("content-disposition", `attachment; filename="${ad}"; filename*=UTF-8''${encodeURIComponent(tamAd)}`)
            .send(xlsx([attendanceSheet(k, sonuc, tercih, now)]) as unknown as AttendanceSheetsResponse);
        }
        const ad = `puantaj-${from}_${to}${ofis ? `-${ascii(ofis)}` : ""}.zip`;
        return reply
          .type("application/zip")
          .header("content-disposition", `attachment; filename="${ad}"`)
          .send(attendanceZip(sonuc, tercih, now, user.saatDilimi) as unknown as AttendanceSheetsResponse);
      },
    );

    app.get(
      "/crm-reports/time-by",
      {
        schema: {
          tags: ["raporlar"],
          summary: "Birimlere harcanan zaman: müşteri, proje, departman ya da iş türü kırılımı ve eğilim (yalnızca yöneticiler, kendi alt birimleri)",
          security,
          querystring: TimeByQuery,
          response: { 200: TimeByResponse, ...errors },
        },
      },
      async (req, reply) => {
        const user = req.authUser!;
        const { boyut, from, to, birim, format } = req.query;
        checkRange(from, to);
        const kapsam = await managerScope(db, user, birim);
        const sonuc = await timeBy(db, { boyut, from, to }, kapsam);
        await audit(db, user.employeeId, "ZAMAN_RAPORU", `${from}/${to}`, { boyut, birim: birim ?? null, format });
        if (format === "json") return sonuc;
        const tercih = (await loadPreferences(db, [user.employeeId])).get(user.employeeId) ?? { dil: "tr" as const, bolge: "tr-TR" as const };
        const sayfa = timeBySheet(sonuc, tercih.dil);
        const kok = `zaman-${boyut}-${from}-${to}`;
        if (format === "xlsx") {
          return reply
            .type(XLSX_TURU)
            .header("content-disposition", `attachment; filename="${kok}.xlsx"`)
            .send(xlsx([sayfa]) as unknown as TimeByResponse);
        }
        return reply
          .type("text/csv; charset=utf-8")
          .header("content-disposition", `attachment; filename="${kok}.csv"`)
          .serializer((p: unknown) => p as string)
          .send(csv(sayfa, tercih.bolge) as unknown as TimeByResponse);
      },
    );

    app.get(
      "/crm-reports/customers/:musteri",
      {
        schema: {
          tags: ["raporlar"],
          summary: "Müşteri kartında zaman: bu ay ve toplam süre, en çok zaman alan görevler, saha ziyaretleri (yalnızca yöneticiler, kendi alt birimleri)",
          security,
          params: CustomerTimeParams,
          querystring: CustomerTimeQuery,
          response: { 200: CustomerTimeResponse, ...errors },
        },
      },
      async (req) => {
        const user = req.authUser!;
        const kapsam = await managerScope(db, user, req.query.birim);
        const ay = businessDayOf(new Date(), user.saatDilimi).slice(0, 7);
        const sonuc = await customerTime(db, req.params.musteri, kapsam, ay);
        await audit(db, user.employeeId, "MUSTERI_ZAMANI", req.params.musteri, { birim: req.query.birim ?? null });
        return sonuc;
      },
    );

    app.get(
      "/crm-reports/meeting-load",
      {
        schema: {
          tags: ["raporlar"],
          summary: "Toplantı yükü: kişi ve ekip başına haftalık toplantı saati, net çalışmaya oranı (yalnızca yöneticiler, kendi alt birimleri)",
          security,
          querystring: MeetingLoadQuery,
          response: { 200: MeetingLoadResponse, ...errors },
        },
      },
      async (req, reply) => {
        const user = req.authUser!;
        const { from, to, birim, format, gorunum } = req.query;
        checkRange(from, to);
        const kapsam = await managerScope(db, user, birim);
        const sonuc = await meetingLoad(db, from, to, kapsam);
        await audit(db, user.employeeId, "TOPLANTI_YUKU", `${from}/${to}`, { birim: birim ?? null, format });
        if (format === "json") return sonuc;
        const tercih = (await loadPreferences(db, [user.employeeId])).get(user.employeeId) ?? { dil: "tr" as const, bolge: "tr-TR" as const };
        const kok = `toplanti-yuku-${from}-${to}`;
        if (format === "xlsx") {
          return reply
            .type(XLSX_TURU)
            .header("content-disposition", `attachment; filename="${kok}.xlsx"`)
            .send(xlsx([meetingLoadSheet(sonuc, "kisi", tercih.dil), meetingLoadSheet(sonuc, "ekip", tercih.dil)]) as unknown as MeetingLoadResponse);
        }
        return reply
          .type("text/csv; charset=utf-8")
          .header("content-disposition", `attachment; filename="${kok}${gorunum === "ekip" ? "-ekip" : ""}.csv"`)
          .serializer((p: unknown) => p as string)
          .send(csv(meetingLoadSheet(sonuc, gorunum, tercih.dil), tercih.bolge) as unknown as MeetingLoadResponse);
      },
    );
  };
