/**
 * CRM raporları. Şartname v2 → CRM ekranları; API uç noktaları → CRM.
 *
 * - `GET /crm-reports/payroll?ay=&ofis=&format=&gorunum=`: aylık bordro çıktısı; yalnızca İK ve
 *   muhasebe. Kişi bazında günlük geliş/çıkış, net çalışma, açıklanmamış süre (bilgi olarak, ayrı
 *   sütunda), haftalık 45 saati aşan süre ve tatilde çalışma. Kaynak kapanmış günlerin özetleridir
 *   (`daily_summaries`); süren gün yer almaz. Haftalık fazla çalışma Pazartesi–Pazar haftası üzerinden
 *   hesaplanır ve haftanın bittiği ayın çıktısına yazılır (yalnızca Türkiye'deki çalışanlar). CSV
 *   Excel'in açabileceği biçimdedir (UTF-8 BOM, `;` ayırıcı); başlıklar ve sayılar isteyenin Ayarlar'daki
 *   dil ve bölge biçimine uyar. Her çıktı denetim kaydına yazılır.
 */
import { sql } from "drizzle-orm";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { ErrorResponse, PayrollQuery, PayrollResponse, type DayStatus, type PayrollEmployee, type Preferences } from "@gtts/api";
import { queryRows, type Db } from "../db/client.js";
import { requireUser, type AuthUser, type UserAuthOptions } from "../auth/user-token.js";
import { HttpError } from "../http-error.js";
import { audit } from "../audit.js";
import { WEEKLY_LIMIT_SN } from "../compute/exceptions.js";
import { addDays, businessDayOf } from "../compute/tz.js";
import { loadPreferences } from "../preferences.js";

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
};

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
          AND ((e.aktif AND (e.ise_giris IS NULL OR e.ise_giris <= ${son}::date))
               OR EXISTS (SELECT 1 FROM daily_summaries s WHERE s.employee_id = e.id AND s.is_gunu BETWEEN ${ilk}::date AND ${son}::date))
        ORDER BY e.ad_soyad NULLS LAST, e.crm_personel_id`,
  );
  const ids = kisiler.map((k) => k.id);
  if (ids.length === 0) return { ay, kesin: false, kisiler: [] };
  const [gunler, haftalar, [kuyruk]] = await Promise.all([
    queryRows<SummaryRow>(
      db,
      sql`SELECT employee_id, is_gunu::text, gun_durumu, gelis, cikis, tahmini_cikis, net_calisma_sn, beklenen_sn,
                 tatil_calismasi_sn, aciklanmamis_sn, gunluk_sinir_asildi
          FROM daily_summaries
          WHERE employee_id = ANY(${sql.param(ids)}::uuid[]) AND is_gunu BETWEEN ${ilk}::date AND ${son}::date
          ORDER BY is_gunu`,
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
  ]);
  // Ay, en geç gün (UTC-12) de 05:00'te kapandıktan ve kuyruk boşaldıktan sonra kesinleşir.
  const kesin = businessDayOf(now, "Etc/GMT+12") > son && (kuyruk?.n ?? 0) === 0;

  const out: PayrollEmployee[] = kisiler.map((k) => {
    const g = gunler.filter((r) => r.employee_id === k.id);
    const kuralVar = k.ulke === "TR";
    const h = kuralVar
      ? haftalar
          .filter((r) => r.employee_id === k.id)
          .map((r) => ({ hafta_baslangic: r.hafta, net_calisma_sn: Number(r.net), fazla_sn: Math.max(0, Number(r.net) - WEEKLY_LIMIT_SN) }))
      : [];
    const sum = (f: (r: SummaryRow) => number | null) => g.reduce((s, r) => s + (f(r) ?? 0), 0);
    const say = (...d: DayStatus[]) => g.filter((r) => d.includes(r.gun_durumu)).length;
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
        tatil_calismasi_sn: sum((r) => r.tatil_calismasi_sn),
        aciklanmamis_sn: sum((r) => r.aciklanmamis_sn),
        izin_gun: say("IZIN") + 0.5 * say("YARIM_GUN_IZIN"),
        raporlu_gun: say("RAPORLU"),
        devamsiz_gun: g.filter((r) => r.gelis === null && (r.beklenen_sn ?? 0) > 0 && r.gun_durumu === "NORMAL").length,
      },
    };
  });
  return { ay, kesin, kisiler: out };
}

// ───────────── CSV ─────────────

const BASLIK = {
  tr: {
    sicil: "Sicil no", ad: "Ad soyad", ofis: "Ofis", tarih: "Tarih", durum: "Gün durumu", gelis: "Geliş", cikis: "Çıkış",
    tahmini: "Çıkış tahmini", gun: "Çalışılan gün", net: "Net çalışma (sa)", beklenen: "Beklenen (sa)",
    fazla: "Haftalık 45 saati aşan (sa)", tatil: "Tatilde çalışma (sa)", izin: "İzinli gün", rapor: "Raporlu gün",
    devamsiz: "Devamsız gün", aciklanmamis: "Açıklanmamış (sa, bilgi)", sinir: "11 saat aşıldı", evet: "evet", hayir: "",
  },
  en: {
    sicil: "Employee no", ad: "Name", ofis: "Office", tarih: "Date", durum: "Day status", gelis: "Arrival", cikis: "Departure",
    tahmini: "Departure estimated", gun: "Days worked", net: "Net work (h)", beklenen: "Expected (h)",
    fazla: "Over 45 h/week (h)", tatil: "Holiday work (h)", izin: "Leave days", rapor: "Sick days",
    devamsiz: "Absent days", aciklanmamis: "Unexplained (h, info)", sinir: "Over 11 h", evet: "yes", hayir: "",
  },
} as const;

function hucre(v: string | number | null): string {
  const s = v === null ? "" : String(v);
  return /[;"\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function payrollCsv(r: PayrollResponse, gorunum: "ozet" | "gunluk", tercih: Pick<Preferences, "dil" | "bolge">): string {
  const b = BASLIK[tercih.dil];
  const sayi = new Intl.NumberFormat(tercih.bolge, { minimumFractionDigits: 2, maximumFractionDigits: 2, useGrouping: false });
  const saat = (sn: number | null) => (sn === null ? null : sayi.format(sn / 3600));
  const gunSayisi = new Intl.NumberFormat(tercih.bolge, { maximumFractionDigits: 1, useGrouping: false });
  // Geliş ve çıkış çalışanın yerel saatiyle: YYYY-AA-GG SS:DD.
  const yerel = (iso: string | null, tz: string) =>
    iso === null ? null : new Intl.DateTimeFormat("sv-SE", { timeZone: tz, dateStyle: "short", timeStyle: "short" }).format(new Date(iso));
  const satirlar: (string | number | null)[][] = [];
  if (gorunum === "ozet") {
    satirlar.push([b.sicil, b.ad, b.ofis, b.gun, b.net, b.beklenen, b.fazla, b.tatil, b.izin, b.rapor, b.devamsiz, b.aciklanmamis]);
    for (const k of r.kisiler) {
      const t = k.toplam;
      satirlar.push([k.crm_personel_id, k.ad_soyad, k.ofis, t.calisilan_gun, saat(t.net_calisma_sn), saat(t.beklenen_sn), saat(t.haftalik_fazla_sn),
        saat(t.tatil_calismasi_sn), gunSayisi.format(t.izin_gun), t.raporlu_gun, t.devamsiz_gun, saat(t.aciklanmamis_sn)]);
    }
  } else {
    satirlar.push([b.sicil, b.ad, b.tarih, b.durum, b.gelis, b.cikis, b.tahmini, b.net, b.beklenen, b.tatil, b.sinir, b.aciklanmamis]);
    for (const k of r.kisiler) {
      for (const g of k.gunler) {
        satirlar.push([k.crm_personel_id, k.ad_soyad, g.tarih, g.gun_durumu, yerel(g.gelis, k.saat_dilimi), yerel(g.cikis, k.saat_dilimi),
          g.tahmini_cikis ? b.evet : b.hayir, saat(g.net_calisma_sn), saat(g.beklenen_sn), saat(g.tatil_calismasi_sn),
          g.gunluk_sinir_asildi ? b.evet : b.hayir, saat(g.aciklanmamis_sn)]);
      }
    }
  }
  return "﻿" + satirlar.map((s) => s.map(hucre).join(";")).join("\r\n") + "\r\n";
}

export const reportRoutes = (db: Db, auth: UserAuthOptions | null): FastifyPluginAsyncZod =>
  async function (app) {
    app.addHook("preHandler", requireUser(db, auth));

    app.get(
      "/crm-reports/payroll",
      {
        schema: {
          tags: ["raporlar"],
          summary: "Aylık bordro çıktısı (yalnızca İK ve muhasebe; format=csv ile CSV)",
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
        const ad = `bordro-${ay}${ofis ? `-${ofis}` : ""}${gorunum === "gunluk" ? "-gunluk" : ""}.csv`;
        return reply
          .type("text/csv; charset=utf-8")
          .header("content-disposition", `attachment; filename="${ad}"`)
          .serializer((p: unknown) => p as string)
          .send(payrollCsv(sonuc, gorunum, tercih) as unknown as PayrollResponse);
      },
    );
  };
