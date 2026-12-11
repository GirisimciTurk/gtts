/**
 * "Benim günüm": çalışanın kendi günü ve haftası. Yalnızca token sahibinin verisi döner;
 * kendi verisini görmek access_log'a yazılmaz. Gün yanıtı düzeltme formunun bağlamını da taşır:
 * o günün talepleri, talebin açılabileceği aralık ve GOREV düzeltmesinde seçilebilen görevler.
 *
 * Panel (telefon dahil) sabah planını, günlük işleri ve akşam raporunu masaüstüyle aynı kurallarla
 * girer (day-plan.ts, daily-work.ts); bilgisayar etkinliğinin anlık sınıflandırması (mola penceresi)
 * yalnızca masaüstündedir.
 */
import { sql } from "drizzle-orm";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import {
  AccessLogResponse,
  AccountResponse,
  AgentTask,
  CloseRequest,
  CloseResponse,
  DayParams,
  ErrorResponse,
  LeaveBalanceResponse,
  MyDayParams,
  MyDayResponse,
  MyWeekQuery,
  MyWeekResponse,
  OwnTaskParams,
  OwnTaskUpdate,
  PersonalDataExport,
  PlanRequest,
  PlanResponse,
  ReportResponse,
  WorkAddRequest,
  WorkItemParams,
  WorkItemUpdate,
  WorkResponse,
  type CorrectionChange,
  type DaySummary,
  type TimelineEntry,
} from "@gtts/api";
import { queryRows, withViewer, type Db } from "../db/client.js";
import { requireUser, type UserAuthOptions } from "../auth/user-token.js";
import { accountOf, requestIp } from "../account.js";
import { personalData } from "../personal-data.js";
import { addWork, loadWork, planOpenTask, setWorkDone, updateOwnTask, workDate } from "../daily-work.js";
import { buildPlan, buildReport, closeDay, resolveDate, savePlan } from "../day-plan.js";
import { audit } from "../audit.js";
import type { DayTotals, TimeEntry } from "../compute/day.js";
import { computeEmployeeDay, loadEmployee, type EmployeeRow } from "../compute/recompute.js";
import { addDays, businessDayOf, businessDayWindow, isoWeekday } from "../compute/tz.js";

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
 * Çalışanın o günkü kaydı, Benim günüm'de gördüğüyle aynı: kayıtlı özet ve zaman çizelgesi, gün
 * kapanmadıysa canlı hesaplama. Düzeltme talebinin eski değeri de buradan doldurulur.
 */
export async function currentDay(db: Db, emp: EmployeeRow, tarih: string, now: Date) {
  const stored = (await storedSummaries(db, emp.id, tarih, tarih)).get(tarih);
  return daySummary(db, emp, tarih, now, stored, true);
}

interface CorrectionRow {
  id: string;
  tur: CorrectionChange["tur"];
  yeni_deger: CorrectionChange;
  gerekce: string;
  durum: "BEKLIYOR" | "ONAYLANDI" | "REDDEDILDI";
  talep_zamani: Date;
  karar_zamani: Date | null;
  karar_gerekcesi: string | null;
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

export const meRoutes = (db: Db, auth: UserAuthOptions | null, webPanel: string | null = null): FastifyPluginAsyncZod =>
  async (app) => {
    app.addHook("preHandler", requireUser(db, auth));

    // Günlük işlerim (panel, mobil): masaüstündeki listenin aynısı (daily-work.ts).
    const workErrors = { 400: ErrorResponse, 401: ErrorResponse, 403: ErrorResponse, 404: ErrorResponse, 409: ErrorResponse };
    app.get(
      "/me/day/:tarih/work",
      {
        schema: {
          tags: ["benim günüm"],
          security: [{ crmKullanici: [] }],
          summary: "Günlük işlerim: bugünün planındaki işler ve yapıldı işaretleri",
          params: DayParams,
          response: { 200: WorkResponse, ...workErrors },
        },
      },
      async (req) => {
        const emp = (await loadEmployee(db, req.authUser!.employeeId))!;
        return loadWork(db, emp, workDate(emp, req.params.tarih, new Date()));
      },
    );

    app.put(
      "/me/day/:tarih/work/:task_id",
      {
        schema: {
          tags: ["benim günüm"],
          security: [{ crmKullanici: [] }],
          summary: "İşi yapıldı işaretler ya da işareti kaldırır (yalnızca bugün, gün kapanmadan)",
          params: WorkItemParams,
          body: WorkItemUpdate,
          response: { 200: WorkResponse, ...workErrors },
        },
      },
      async (req) => {
        const emp = (await loadEmployee(db, req.authUser!.employeeId))!;
        const now = new Date();
        const tarih = workDate(emp, req.params.tarih, now);
        await setWorkDone(db, emp, tarih, req.params.task_id, req.body.tamamlandi, now);
        return loadWork(db, emp, tarih, now);
      },
    );

    app.post(
      "/me/day/:tarih/work",
      {
        schema: {
          tags: ["benim günüm"],
          security: [{ crmKullanici: [] }],
          summary: "Hızlı ekleme: kendine görev açar ve bugünün planının sonuna ekler",
          description: "Yalnızca bugün, gün kapanmadan (409). Plan girilmemişse bu iş planı başlatır. Yanıt GET …/work ile aynıdır.",
          params: DayParams,
          body: WorkAddRequest,
          response: { 200: WorkResponse, ...workErrors },
        },
      },
      async (req) => {
        const emp = (await loadEmployee(db, req.authUser!.employeeId))!;
        const now = new Date();
        const tarih = workDate(emp, req.params.tarih, now);
        await addWork(db, emp, tarih, req.body.baslik, now);
        return loadWork(db, emp, tarih, now);
      },
    );

    app.post(
      "/me/day/:tarih/work/:task_id",
      {
        schema: {
          tags: ["benim günüm"],
          security: [{ crmKullanici: [] }],
          summary: "Açık bir görevi bugüne alır (bugünün planının sonuna ekler)",
          description:
            "Kişiye atanmış açık görev (kendi açtığı ya da yöneticinin atadığı) bugünün planına eklenir; zaten plandaysa değişmez. " +
            "Yalnızca bugün, gün kapanmadan (409). Plan girilmemişse bu iş planı başlatır. Yanıt GET …/work ile aynıdır.",
          params: WorkItemParams,
          response: { 200: WorkResponse, ...workErrors },
        },
      },
      async (req) => {
        const emp = (await loadEmployee(db, req.authUser!.employeeId))!;
        const now = new Date();
        const tarih = workDate(emp, req.params.tarih, now);
        await planOpenTask(db, emp, tarih, req.params.task_id, now);
        return loadWork(db, emp, tarih, now);
      },
    );

    app.patch(
      "/me/tasks/:id",
      {
        schema: {
          tags: ["benim günüm"],
          security: [{ crmKullanici: [] }],
          summary: "Kendi açtığı görevi yeniden adlandırır ya da iptal eder",
          description:
            "PATCH /agent/tasks/{id} ile aynı: yöneticinin atadığı görev değiştirilemez (403); tamamlanmış görev iptal " +
            "edilemez (409). İptal edilen görev açık listelerden ve bugünün planından kalkar (yapıldı işaretlenmişse kalır).",
          params: OwnTaskParams,
          body: OwnTaskUpdate,
          response: { 200: AgentTask, ...workErrors },
        },
      },
      async (req) => {
        const emp = (await loadEmployee(db, req.authUser!.employeeId))!;
        return updateOwnTask(db, emp, req.params.id, req.body, new Date());
      },
    );

    // Sabah planı ve akşam raporu (panel, mobil): masaüstündeki pencerelerin aynısı (day-plan.ts).
    app.get(
      "/me/day/:tarih/plan",
      {
        schema: {
          tags: ["benim günüm"],
          security: [{ crmKullanici: [] }],
          summary: "Sabah planı penceresinin içeriği (GET /agent/day/{tarih}/plan ile aynı)",
          params: DayParams,
          response: { 200: PlanResponse, ...workErrors },
        },
      },
      async (req) => {
        const emp = (await loadEmployee(db, req.authUser!.employeeId))!;
        const now = new Date();
        return buildPlan(db, emp, resolveDate(emp, req.params.tarih, now), now);
      },
    );

    app.put(
      "/me/day/:tarih/plan",
      {
        schema: {
          tags: ["benim günüm"],
          security: [{ crmKullanici: [] }],
          summary: "Sabah planını yazar (PUT /agent/day/{tarih}/plan ile aynı); gün kapanana kadar değiştirilebilir",
          params: DayParams,
          body: PlanRequest,
          response: { 200: PlanResponse, ...workErrors },
        },
      },
      async (req) => {
        const emp = (await loadEmployee(db, req.authUser!.employeeId))!;
        const now = new Date();
        const tarih = resolveDate(emp, req.params.tarih, now);
        await savePlan(db, emp, tarih, req.body, now);
        return buildPlan(db, emp, tarih, now);
      },
    );

    app.get(
      "/me/day/:tarih/report",
      {
        schema: {
          tags: ["benim günüm"],
          security: [{ crmKullanici: [] }],
          summary: "Akşam raporu için ön doldurulmuş veri (GET /agent/day/{tarih}/report ile aynı)",
          params: DayParams,
          response: { 200: ReportResponse, ...workErrors },
        },
      },
      async (req) => {
        const emp = (await loadEmployee(db, req.authUser!.employeeId))!;
        const now = new Date();
        return buildReport(db, emp, resolveDate(emp, req.params.tarih, now), now);
      },
    );

    app.post(
      "/me/day/:tarih/close",
      {
        schema: {
          tags: ["benim günüm"],
          security: [{ crmKullanici: [] }],
          summary: "Akşam raporunu onaylar ve günü kapatır (POST /agent/day/{tarih}/close ile aynı)",
          description:
            "Yalnızca bugün ve önceki 7 gün (400); kapatılmış gün 409. Dağıtım ve sınıflandırma dizileri verilmeyebilir. " +
            "Bugün kapatılınca çalışan zamanlayıcı durur.",
          params: DayParams,
          body: CloseRequest,
          response: { 200: CloseResponse, ...workErrors },
        },
      },
      async (req) => {
        const emp = (await loadEmployee(db, req.authUser!.employeeId))!;
        const now = new Date();
        const tarih = resolveDate(emp, req.params.tarih, now);
        const raporZamani = await closeDay(db, emp, tarih, req.body, now, null);
        return { tarih, rapor_zamani: raporZamani.toISOString() };
      },
    );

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
        const tarih = req.params.tarih;
        return withViewer(db, { employeeId: user.employeeId, ik: user.roller.has("IK") }, async (vdb) => {
          const emp = (await loadEmployee(vdb, user.employeeId))!;
          const gun = await currentDay(vdb, emp, tarih, now);
          const duzeltmeler = await queryRows<CorrectionRow>(vdb, sql`
            SELECT id, tur, yeni_deger, gerekce, durum, talep_zamani, karar_zamani, karar_gerekcesi FROM corrections
            WHERE employee_id = ${emp.id} AND is_gunu = ${tarih}::date ORDER BY talep_zamani DESC`);
          const gorevIds = [...new Set(gun.zaman_cizelgesi.map((e) => e.task_id).filter((t): t is string => t !== null))];
          const gorevler = await queryRows<{ id: string; baslik: string; durum: "ACIK" | "TAMAMLANDI" | "IPTAL" }>(vdb, sql`
            SELECT id, baslik, durum FROM tasks
            WHERE atanan_id = ${emp.id} AND (durum = 'ACIK' OR id = ANY(${sql.param(gorevIds)}::uuid[]))
            ORDER BY durum, olusturma_zamani DESC`);
          const window = businessDayWindow(tarih, emp.saatDilimi);
          return {
            ...gun,
            duzeltmeler: duzeltmeler.map((c) => ({
              ...c,
              talep_zamani: c.talep_zamani.toISOString(),
              karar_zamani: c.karar_zamani?.toISOString() ?? null,
            })),
            duzeltme_baglami: {
              acik: window.baslangic <= now,
              gun_baslangic: window.baslangic.toISOString(),
              en_gec: (window.bitis < now ? window.bitis : now).toISOString(),
              gorevler,
            },
          };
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
      "/me/account",
      {
        schema: {
          tags: ["benim günüm"],
          summary: "Hesabım: kim olarak kayıtlıyım, ofisim ve birimlerim, cihazlarım, son bildirilen ağ",
          description: "Yalnızca isteyen kişinin kendi bilgisi. Panel ve mobil uygulama kullanır.",
          security: [{ crmKullanici: [] }],
          response: { 200: AccountResponse, 401: ErrorResponse, 403: ErrorResponse, 503: ErrorResponse },
        },
      },
      async (req) => accountOf(db, req.authUser!.employeeId, { buCihaz: null, ip: requestIp(req), webPanel }),
    );

    app.get(
      "/me/export",
      {
        schema: {
          tags: ["benim günüm"],
          summary: "Verilerimi indir (KVKK m.11)",
          description:
            "SyncHUB'ın isteyen kişi hakkında tuttuğu bütün kayıtlar tek JSON dosyasında (indirme olarak). Başkaları " +
            "hakkında yaptığı işlemler ve teknik sütunlar yoktur. Her indirme denetim kaydına yazılır.",
          security: [{ crmKullanici: [] }],
          response: { 200: PersonalDataExport, 401: ErrorResponse, 403: ErrorResponse, 503: ErrorResponse },
        },
      },
      async (req, reply) => {
        const user = req.authUser!;
        const now = new Date();
        const veri = await personalData(db, user.employeeId, now);
        const satir = veri.bolumler.reduce((n, b) => n + b.satirlar.length, 0);
        await audit(db, user.employeeId, "KISISEL_VERI_INDIRME", `employee:${user.employeeId}`, { satir });
        const kim = String(veri.kisi.crm_personel_id ?? "kisi").replace(/[^A-Za-z0-9_-]/g, "_");
        reply.header("content-disposition", `attachment; filename="gtts-verilerim-${kim}-${now.toISOString().slice(0, 10)}.json"`);
        return veri;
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
