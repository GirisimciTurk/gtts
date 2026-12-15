/**
 * Sabah planı, akşam raporu, günlük işlerim ve saha bildirimi. Şartname v2 → Sabah planı ve akşam raporu;
 * Tatiller, izinler … → Saha günleri. Ajan ve mobil uygulama kullanır; kurallar panelle ortaktır
 * (day-plan.ts, daily-work.ts, field-days.ts).
 *
 * Akşam raporu ön doldurulmuş gelir: süreler günün canlı hesabından okunur. Onay günü kapatır
 * (daily_plans.onaylandi); sonraki değişiklikler düzeltme talebiyle yapılır. Gün yalnızca bugün ve önceki
 * 7 gün için kapatılabilir.
 */
import { breakAllowance } from "../compute/break-allowance.js";
import { sql } from "drizzle-orm";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import {
  AgentDaySummaryResponse,
  CloseRequest,
  CloseResponse,
  DayParams,
  ErrorResponse,
  FieldDay,
  FieldDayRequest,
  FieldDaysResponse,
  PlanRequest,
  PlanResponse,
  ReportResponse,
  StartResponse,
  WorkAddRequest,
  WorkItemParams,
  WorkItemUpdate,
  WorkResponse,
} from "@gtts/api";
import { queryRows, type Db } from "../db/client.js";
import { requireDevice, type AgentAuthOptions } from "../auth/agent-auth.js";
import { loadEmployee } from "../compute/recompute.js";
import { businessDayOf } from "../compute/tz.js";
import { HttpError } from "../http-error.js";
import { listOwnFieldDays, submitFieldDay } from "../field-days.js";
import { currentDay } from "./me.js";
import { setTracking } from "../tracking.js";
import { addWork, loadWork, planOpenTask, setWorkDone } from "../daily-work.js";
import { buildPlan, buildReport, closeDay, planRow, resolveDate, savePlan } from "../day-plan.js";

const errors = { 400: ErrorResponse, 401: ErrorResponse, 403: ErrorResponse, 404: ErrorResponse, 409: ErrorResponse, 503: ErrorResponse };
const security = [{ cihazSertifikasi: [], ajanToken: [] }];

export const agentDayRoutes = (db: Db, auth: AgentAuthOptions | null): FastifyPluginAsyncZod =>
  async (app) => {
    app.addHook("preHandler", requireDevice(db, auth));

    const employee = async (employeeId: string) => (await loadEmployee(db, employeeId))!;

    app.get(
      "/agent/day/:tarih/summary",
      {
        schema: {
          tags: ["ajan"],
          summary: "Tepsi paneli (Bugünüm): o ana kadarki gün özeti, plan ve kapanış durumu",
          security,
          params: DayParams,
          response: { 200: AgentDaySummaryResponse, ...errors },
        },
      },
      async (req) => {
        const emp = await employee(req.authDevice!.employeeId);
        const now = new Date();
        const tarih = resolveDate(emp, req.params.tarih, now);
        const [{ ozet }, plan, hakDk] = await Promise.all([currentDay(db, emp, tarih, now), planRow(db, emp.id, tarih), breakAllowance(db, emp.id, tarih)]);
        return {
          ozet,
          plan_girildi: plan?.plan_zamani != null,
          gun_kapandi: plan?.onaylandi ?? false,
          mola_hakki_sn: hakDk === null ? null : hakDk * 60,
        };
      },
    );

    app.get(
      "/agent/day/:tarih/plan",
      { schema: { tags: ["ajan"], summary: "Sabah planı penceresinin içeriği", security, params: DayParams, response: { 200: PlanResponse, ...errors } } },
      async (req) => {
        const emp = await employee(req.authDevice!.employeeId);
        const now = new Date();
        return buildPlan(db, emp, resolveDate(emp, req.params.tarih, now), now);
      },
    );

    app.put(
      "/agent/day/:tarih/plan",
      {
        schema: {
          tags: ["ajan"],
          summary: "Sabah planını yazar (en az 1 iş, isteğe bağlı not); gün kapanana kadar değiştirilebilir",
          security,
          params: DayParams,
          body: PlanRequest,
          response: { 200: PlanResponse, ...errors },
        },
      },
      async (req) => {
        const emp = await employee(req.authDevice!.employeeId);
        const now = new Date();
        const tarih = resolveDate(emp, req.params.tarih, now);
        await savePlan(db, emp, tarih, req.body, now);
        return buildPlan(db, emp, tarih, now);
      },
    );

    app.get(
      "/agent/day/:tarih/work",
      {
        schema: {
          tags: ["ajan"],
          summary: "Günlük işlerim: bugünün planındaki işler, yapıldı işaretleri ve çalışan zamanlayıcı",
          description: "`calisan_gorev_id`: zamanlayıcının bugün çalıştığı görev (yalnızca bugün; yoksa null). `kendi`: çalışanın açtığı iş.",
          security,
          params: DayParams,
          response: { 200: WorkResponse, ...errors },
        },
      },
      async (req) => {
        const emp = await employee(req.authDevice!.employeeId);
        return loadWork(db, emp, resolveDate(emp, req.params.tarih, new Date()));
      },
    );

    app.post(
      "/agent/day/:tarih/work",
      {
        schema: {
          tags: ["ajan"],
          summary: "Hızlı ekleme: kendine görev açar ve bugünün planının sonuna ekler",
          description: "Yalnızca bugün, gün kapanmadan (409). Plan girilmemişse bu iş planı başlatır. Yanıt GET …/work ile aynıdır.",
          security,
          params: DayParams,
          body: WorkAddRequest,
          response: { 200: WorkResponse, ...errors },
        },
      },
      async (req) => {
        const emp = await employee(req.authDevice!.employeeId);
        const now = new Date();
        const tarih = resolveDate(emp, req.params.tarih, now);
        await addWork(db, emp, tarih, req.body.baslik, now);
        return loadWork(db, emp, tarih, now);
      },
    );

    app.post(
      "/agent/day/:tarih/work/:task_id",
      {
        schema: {
          tags: ["ajan"],
          summary: "Açık bir görevi bugüne alır (bugünün planının sonuna ekler)",
          description:
            "Kişiye atanmış açık görev (kendi açtığı ya da yöneticinin atadığı) bugünün planına eklenir; zaten plandaysa değişmez. " +
            "Yalnızca bugün, gün kapanmadan (409). Plan girilmemişse bu iş planı başlatır. Yanıt GET …/work ile aynıdır.",
          security,
          params: WorkItemParams,
          response: { 200: WorkResponse, ...errors },
        },
      },
      async (req) => {
        const emp = await employee(req.authDevice!.employeeId);
        const now = new Date();
        const tarih = resolveDate(emp, req.params.tarih, now);
        await planOpenTask(db, emp, tarih, req.params.task_id, now);
        return loadWork(db, emp, tarih, now);
      },
    );

    app.put(
      "/agent/day/:tarih/work/:task_id",
      {
        schema: {
          tags: ["ajan"],
          summary: "İşi yapıldı işaretler ya da işareti kaldırır (yalnızca bugün, gün kapanmadan)",
          description:
            "İşaret plan kalemine ve göreve yazılır: akşam raporunda \"Tamamlandı\" hazır gelir, görev tamamlanmış sayılır. " +
            "Zamanlayıcı bu işte çalışıyorsa durur.",
          security,
          params: WorkItemParams,
          body: WorkItemUpdate,
          response: { 200: WorkResponse, ...errors },
        },
      },
      async (req) => {
        const emp = await employee(req.authDevice!.employeeId);
        const now = new Date();
        const tarih = resolveDate(emp, req.params.tarih, now);
        await setWorkDone(db, emp, tarih, req.params.task_id, req.body.tamamlandi, now, req.authDevice!.id);
        return loadWork(db, emp, tarih, now);
      },
    );

    app.get(
      "/agent/day/:tarih/report",
      {
        schema: {
          tags: ["ajan"],
          summary: "Akşam raporu için ön doldurulmuş veri (görev süreleri, toplantılar, görevsiz ve açıklanmamış süre)",
          security,
          params: DayParams,
          response: { 200: ReportResponse, ...errors },
        },
      },
      async (req) => {
        const emp = await employee(req.authDevice!.employeeId);
        const now = new Date();
        return buildReport(db, emp, resolveDate(emp, req.params.tarih, now), now);
      },
    );

    app.post(
      "/agent/day/:tarih/close",
      {
        schema: {
          tags: ["ajan"],
          summary: "Akşam raporunu onaylar: görev durumları, dağıtımlar, sınıflandırmalar; günü kapatır",
          description:
            "Yalnızca bugün ve önceki 7 gün (400). Onaydan sonra değişiklikler düzeltme talebiyle yapılır (409). " +
            "Bugün kapatılınca çalışan zamanlayıcı durur.",
          security,
          params: DayParams,
          body: CloseRequest,
          response: { 200: CloseResponse, ...errors },
        },
      },
      async (req) => {
        const device = req.authDevice!;
        const emp = await employee(device.employeeId);
        const now = new Date();
        const tarih = resolveDate(emp, req.params.tarih, now);
        const raporZamani = await closeDay(db, emp, tarih, req.body, now, device);
        return { tarih, rapor_zamani: raporZamani.toISOString() };
      },
    );

    app.post(
      "/agent/day/:tarih/start",
      {
        schema: {
          tags: ["ajan"],
          summary: "Güne başla: olay toplama bu andan gün sonuna açılır",
          description: "Mesai penceresi dışında ya da \"Günü kapat\"tan sonra çalışan için (şirket ve kişisel cihaz).",
          security,
          params: DayParams,
          response: { 200: StartResponse, ...errors },
        },
      },
      async (req) => {
        const device = req.authDevice!;
        const emp = await employee(device.employeeId);
        const now = new Date();
        const tarih = resolveDate(emp, req.params.tarih, now);
        if (tarih !== businessDayOf(now, emp.saatDilimi)) throw new HttpError(400, "Güne yalnızca bugün başlanabilir");
        return { tarih, zaman: (await setTracking(db, emp, true, device.id, now)).toISOString() };
      },
    );

    app.post(
      "/agent/day/:tarih/pause",
      {
        schema: {
          tags: ["ajan"],
          summary: "Takibi duraklat: \"Güne başla\"ya kadar olay toplanmaz",
          description: "Gün kapanmaz; duraklatılan süre çalışma sayılmaz. Yalnızca bugün için.",
          security,
          params: DayParams,
          response: { 200: StartResponse, ...errors },
        },
      },
      async (req) => {
        const device = req.authDevice!;
        const emp = await employee(device.employeeId);
        const now = new Date();
        const tarih = resolveDate(emp, req.params.tarih, now);
        if (tarih !== businessDayOf(now, emp.saatDilimi)) throw new HttpError(400, "Takip yalnızca bugün duraklatılabilir");
        return { tarih, zaman: (await setTracking(db, emp, false, device.id, now)).toISOString() };
      },
    );

    // ───────────── Saha bildirimi ─────────────

    app.get(
      "/agent/field-days",
      {
        schema: {
          tags: ["ajan"],
          summary: "Saha bildirimlerim (son 30 gün ve ilerisi)",
          security,
          response: { 200: FieldDaysResponse, ...errors },
        },
      },
      async (req) => ({ saha_gunleri: await listOwnFieldDays(db, req.authDevice!.employeeId) }),
    );

    app.post(
      "/agent/field-days",
      {
        schema: {
          tags: ["ajan"],
          summary: "Saha bildirimi açar (onay yöneticide) ya da gerçekleşen saatleri girer",
          description: "Başlangıcı geçmiş (bildirimsiz) saha günü gerekçeyle açılabilir. Konum bilgisi istenmez.",
          security,
          body: FieldDayRequest,
          response: { 200: FieldDay, 201: FieldDay, ...errors },
        },
      },
      async (req, reply) => {
        const { created, field } = await submitFieldDay(db, req.authDevice!.employeeId, req.body);
        return reply.code(created ? 201 : 200).send(field);
      },
    );
  };
