/**
 * "Benim günüm": çalışanın kendi günü ve haftası. Yalnızca token sahibinin verisi döner;
 * kendi verisini görmek access_log'a yazılmaz.
 */
import { sql } from "drizzle-orm";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import {
  AccessLogResponse,
  ErrorResponse,
  LeaveBalanceResponse,
  MyDayParams,
  MyDayResponse,
  MyWeekQuery,
  MyWeekResponse,
  type DaySummary,
  type TimelineEntry,
} from "@gtts/api";
import { queryRows, withViewer, type Db } from "../db/client.js";
import { requireUser, type UserAuthOptions } from "../auth/user-token.js";
import type { DayTotals, TimeEntry } from "../compute/day.js";
import { computeEmployeeDay, loadEmployee, type EmployeeRow } from "../compute/recompute.js";
import { addDays, businessDayOf, isoWeekday } from "../compute/tz.js";

interface SummaryRow {
  is_gunu: string;
  gelis: Date | null;
  cikis: Date | null;
  tahmini_cikis: boolean | null;
  ofis: string | null;
  gun_durumu: DaySummary["gun_durumu"];
  mesai_sn: number;
  net_calisma_sn: number;
  aktif_sn: number;
  toplanti_sn: number;
  mola_sn: number;
  saha_sn: number;
  diger_sn: number | null;
  aciklanmamis_sn: number;
  gorev_orani: string | null;
  beklenen_sn: number;
  tatil_calismasi_sn: number;
  gunluk_sinir_asildi: boolean;
}

function fromRow(r: SummaryRow): DaySummary {
  return {
    tarih: r.is_gunu,
    gun_durumu: r.gun_durumu,
    gelis: r.gelis?.toISOString() ?? null,
    cikis: r.cikis?.toISOString() ?? null,
    tahmini_cikis: r.tahmini_cikis ?? false,
    devam_ediyor: false,
    kesin: true,
    ofis: r.ofis,
    mesai_sn: r.mesai_sn,
    net_calisma_sn: r.net_calisma_sn,
    aktif_sn: r.aktif_sn,
    toplanti_sn: r.toplanti_sn,
    mola_sn: r.mola_sn,
    saha_sn: r.saha_sn,
    diger_sn: r.diger_sn ?? 0,
    aciklanmamis_sn: r.aciklanmamis_sn,
    gorev_orani: r.gorev_orani === null ? null : Number(r.gorev_orani),
    beklenen_sn: r.beklenen_sn,
    tatil_calismasi_sn: r.tatil_calismasi_sn,
    gunluk_sinir_asildi: r.gunluk_sinir_asildi,
  };
}

function fromTotals(tarih: string, t: DayTotals, ofis: string | null): DaySummary {
  return {
    tarih,
    gun_durumu: t.gunDurumu,
    gelis: t.gelis?.toISOString() ?? null,
    cikis: t.cikis?.toISOString() ?? null,
    tahmini_cikis: t.tahminiCikis,
    devam_ediyor: t.devamEdiyor,
    kesin: false,
    ofis,
    mesai_sn: t.mesaiSn,
    net_calisma_sn: t.netCalismaSn,
    aktif_sn: t.aktifSn,
    toplanti_sn: t.toplantiSn,
    mola_sn: t.molaSn,
    saha_sn: t.sahaSn,
    diger_sn: t.digerSn,
    aciklanmamis_sn: t.aciklanmamisSn,
    gorev_orani: t.gorevOrani,
    beklenen_sn: t.beklenenSn,
    tatil_calismasi_sn: t.tatilCalismasiSn,
    gunluk_sinir_asildi: t.gunlukSinirAsildi,
  };
}

const toTimeline = (e: Pick<TimeEntry, "baslangic" | "bitis" | "kategori" | "taskId" | "calendarEventId">): TimelineEntry => ({
  baslangic: e.baslangic.toISOString(),
  bitis: e.bitis.toISOString(),
  kategori: e.kategori,
  task_id: e.taskId,
  calendar_event_id: e.calendarEventId,
});

const SUMMARY_COLUMNS = sql`is_gunu::text, gelis, cikis, tahmini_cikis, ofis, gun_durumu, mesai_sn, net_calisma_sn,
  aktif_sn, toplanti_sn, mola_sn, saha_sn, diger_sn, aciklanmamis_sn, gorev_orani, beklenen_sn,
  tatil_calismasi_sn, gunluk_sinir_asildi`;

async function storedSummaries(db: Db, employeeId: string, from: string, to: string): Promise<Map<string, SummaryRow>> {
  const rows = await queryRows<SummaryRow>(db, sql`
    SELECT ${SUMMARY_COLUMNS} FROM daily_summaries
    WHERE employee_id = ${employeeId} AND is_gunu BETWEEN ${from}::date AND ${to}::date`);
  return new Map(rows.map((r) => [r.is_gunu, r]));
}

async function officeName(db: Db, officeId: number | null): Promise<string | null> {
  if (officeId === null) return null;
  const [row] = await queryRows<{ ad: string }>(db, sql`SELECT ad FROM offices WHERE id = ${officeId}`);
  return row?.ad ?? null;
}

/**
 * Bir günün özeti: kayıtlı özet varsa o (kesin), yoksa canlı hesaplama. Kaydetmeyi hesaplama işi yapar;
 * bu uçlar kullanıcı bağlamında (RLS) yalnızca okur.
 */
async function daySummary(
  db: Db,
  emp: EmployeeRow,
  tarih: string,
  now: Date,
  stored: SummaryRow | undefined,
  withTimeline: boolean,
): Promise<{ ozet: DaySummary; zaman_cizelgesi: TimelineEntry[] }> {
  if (stored) {
    let zaman_cizelgesi: TimelineEntry[] = [];
    if (withTimeline) {
      const entries = await queryRows<TimeEntry>(db, sql`
        SELECT baslangic, bitis, kategori, task_id AS "taskId", calendar_event_id AS "calendarEventId"
        FROM time_entries WHERE employee_id = ${emp.id} AND is_gunu = ${tarih}::date ORDER BY baslangic`);
      zaman_cizelgesi = entries.map(toTimeline);
    }
    return { ozet: fromRow(stored), zaman_cizelgesi };
  }
  const { result } = await computeEmployeeDay(db, emp, tarih, now);
  return {
    ozet: fromTotals(tarih, result.totals, await officeName(db, result.totals.gelisOfisi)),
    zaman_cizelgesi: withTimeline ? result.entries.map(toTimeline) : [],
  };
}

export const meRoutes = (db: Db, auth: UserAuthOptions | null): FastifyPluginAsyncZod =>
  async (app) => {
    app.addHook("preHandler", requireUser(db, auth));

    app.get(
      "/me/day/:tarih",
      {
        schema: {
          tags: ["benim günüm"],
          security: [{ crmKullanici: [] }],
          summary: "Kendi günüm: özet ve zaman çizelgesi",
          description:
            "Gün kapandıysa (yerel 05:00 + 30 dk) kayıtlı özet döner (kesin = true). Bugün için o ana kadarki değerler hesaplanır.",
          params: MyDayParams,
          response: { 200: MyDayResponse, 400: ErrorResponse, 401: ErrorResponse, 403: ErrorResponse, 503: ErrorResponse },
        },
      },
      async (req, reply) => {
        const user = req.authUser!;
        const now = new Date();
        if (req.params.tarih > businessDayOf(now, user.saatDilimi)) {
          return reply.code(400).send({ hata: "Gelecek bir gün sorgulanamaz" });
        }
        return withViewer(db, { employeeId: user.employeeId, ik: user.roller.has("IK") }, async (vdb) => {
          const emp = (await loadEmployee(vdb, user.employeeId))!;
          const stored = (await storedSummaries(vdb, emp.id, req.params.tarih, req.params.tarih)).get(req.params.tarih);
          return daySummary(vdb, emp, req.params.tarih, now, stored, true);
        });
      },
    );

    app.get(
      "/me/week",
      {
        schema: {
          tags: ["benim günüm"],
          security: [{ crmKullanici: [] }],
          summary: "Haftalık toplamlarım (Pazartesi–Pazar, bugüne kadar)",
          querystring: MyWeekQuery,
          response: { 200: MyWeekResponse, 400: ErrorResponse, 401: ErrorResponse, 403: ErrorResponse, 503: ErrorResponse },
        },
      },
      async (req, reply) => {
        const user = req.authUser!;
        const now = new Date();
        const bugun = businessDayOf(now, user.saatDilimi);
        const tarih = req.query.tarih ?? bugun;
        if (tarih > bugun) return reply.code(400).send({ hata: "Gelecek bir hafta sorgulanamaz" });

        const pazartesi = addDays(tarih, 1 - isoWeekday(tarih));
        const pazar = addDays(pazartesi, 6);
        const gunler = await withViewer(db, { employeeId: user.employeeId, ik: user.roller.has("IK") }, async (vdb) => {
          const emp = (await loadEmployee(vdb, user.employeeId))!;
          const stored = await storedSummaries(vdb, emp.id, pazartesi, pazar);
          const out: DaySummary[] = [];
          for (let d = pazartesi; d <= pazar && d <= bugun; d = addDays(d, 1)) {
            out.push((await daySummary(vdb, emp, d, now, stored.get(d), false)).ozet);
          }
          return out;
        });
        const sum = (k: keyof MyWeekResponse["toplam"]) => gunler.reduce((s, g) => s + g[k], 0);
        return {
          hafta_baslangic: pazartesi,
          gunler,
          toplam: {
            mesai_sn: sum("mesai_sn"),
            net_calisma_sn: sum("net_calisma_sn"),
            aktif_sn: sum("aktif_sn"),
            toplanti_sn: sum("toplanti_sn"),
            mola_sn: sum("mola_sn"),
            aciklanmamis_sn: sum("aciklanmamis_sn"),
            beklenen_sn: sum("beklenen_sn"),
            tatil_calismasi_sn: sum("tatil_calismasi_sn"),
          },
        };
      },
    );

    app.get(
      "/me/leave-balance",
      {
        schema: {
          tags: ["benim günüm"],
          summary: "Yıllık izin bakiyem ve hareketleri",
          security: [{ crmKullanici: [] }],
          response: { 200: LeaveBalanceResponse, 401: ErrorResponse, 403: ErrorResponse, 503: ErrorResponse },
        },
      },
      async (req) => {
        const user = req.authUser!;
        return withViewer(db, { employeeId: user.employeeId, ik: user.roller.has("IK") }, async (vdb) => {
          const rows = await queryRows<{ hareket: "HAK_EDIS" | "KULLANIM" | "DUZELTME"; gun: string; zaman: Date; gerekce: string | null }>(
            vdb,
            sql`SELECT hareket, gun, zaman, gerekce FROM leave_balances WHERE employee_id = ${user.employeeId} ORDER BY zaman DESC, id DESC`,
          );
          const hareketler = rows.map((r) => ({ hareket: r.hareket, gun: Number(r.gun), zaman: r.zaman.toISOString(), gerekce: r.gerekce }));
          const bakiye = hareketler.reduce((s, h) => s + (h.hareket === "KULLANIM" ? -h.gun : h.gun), 0);
          return { bakiye_gun: Math.round(bakiye * 10) / 10, hareketler };
        });
      },
    );

    app.get(
      "/me/access-log",
      {
        schema: {
          tags: ["benim günüm"],
          summary: "Verimi kim görüntüledi (son 90 gün)",
          security: [{ crmKullanici: [] }],
          response: { 200: AccessLogResponse, 401: ErrorResponse, 403: ErrorResponse, 503: ErrorResponse },
        },
      },
      async (req) => {
        const user = req.authUser!;
        return withViewer(db, { employeeId: user.employeeId, ik: user.roller.has("IK") }, async (vdb) => {
          const rows = await queryRows<{ zaman: Date; goruntuleyen: string; ad_soyad: string | null; kapsam: string; gerekce: string | null }>(
            vdb,
            sql`SELECT a.zaman, a.goruntuleyen, e.ad_soyad, a.kapsam, a.gerekce
                FROM access_log a LEFT JOIN employees e ON e.id = a.goruntuleyen
                WHERE a.hedef_employee = ${user.employeeId} AND a.zaman > now() - interval '90 days'
                ORDER BY a.zaman DESC LIMIT 500`,
          );
          return {
            kayitlar: rows.map((r) => ({
              zaman: r.zaman.toISOString(),
              goruntuleyen: { employee_id: r.goruntuleyen, ad_soyad: r.ad_soyad },
              kapsam: r.kapsam,
              gerekce: r.gerekce,
            })),
          };
        });
      },
    );
  };
