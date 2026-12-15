import Fastify, { type FastifyError, type FastifyRequest, type FastifyServerOptions } from "fastify";
import type * as pkijs from "pkijs";
import { HttpError } from "./http-error.js";
import type { Preferences } from "@gtts/api";
import { cevirHata, dilBasligi } from "./i18n.js";
import { loadPreferences } from "./preferences.js";
import swagger from "@fastify/swagger";
import {
  jsonSchemaTransform,
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from "fastify-type-provider-zod";
import type { Db } from "./db/client.js";
import { runInScope, type CompanyScope } from "./db/company.js";
import { agentEventsRoutes } from "./routes/agent-events.js";
import { healthRoutes, SERVICE_VERSION } from "./routes/health.js";
import { meRoutes } from "./routes/me.js";
import { presenceRoutes } from "./routes/presence.js";
import { planRoutes } from "./routes/plans.js";
import { taskRoutes } from "./routes/tasks.js";
import { summaryRoutes } from "./routes/summaries.js";
import { agentEkypRoutes, ekypHookRoutes } from "./routes/ekyp.js";
import { approvalRoutes } from "./routes/approvals.js";
import { overtimeRoutes } from "./routes/overtime.js";
import { shiftRoutes } from "./routes/shifts.js";
import { exceptionRoutes } from "./routes/exceptions.js";
import { leaveRoutes } from "./routes/leave.js";
import { holidayRoutes } from "./routes/holidays.js";
import { agentLeaveRoutes } from "./routes/agent-leave.js";
import { attachmentRoutes, type AttachmentDeps } from "./routes/attachments.js";
import { requireDeviceUser } from "./auth/device-user.js";
import { noScanner } from "./attachments/scanner.js";
import type { UpdateManifest } from "./agent/update-manifest.js";
import { agentAttachmentRoutes } from "./routes/agent-attachments.js";
import multipart from "@fastify/multipart";
import { agentRegisterRoutes } from "./routes/agent-register.js";
import { marketingRoutes } from "./routes/marketing.js";
import { marketingSalesRoutes } from "./routes/marketing-sales.js";
import { marketingListingRoutes } from "./routes/marketing-listings.js";
import { agentNotificationRoutes, notificationRoutes } from "./routes/notifications.js";
import { agentConfigRoutes } from "./routes/agent-config.js";
import { agentInputRoutes } from "./routes/agent-inputs.js";
import { syncRoutes } from "./routes/sync.js";
import { agentDayRoutes } from "./routes/agent-day.js";
import { agentAppRoutes } from "./routes/agent-app.js";
import { adminRoutes } from "./routes/admin.js";
import { timesheetRoutes } from "./routes/timesheets.js";
import { recognitionRoutes } from "./routes/recognitions.js";
import { questionRoutes } from "./routes/questions.js";
import { workRoutes } from "./routes/work.js";
import { achievementRoutes } from "./routes/achievements.js";
import { payoutRoutes } from "./routes/payouts.js";
import { coffeeRoutes } from "./routes/coffee.js";
import { demoDayRoutes } from "./routes/demo-day.js";
import { agentFeedbackRoutes, feedbackRoutes } from "./routes/feedback.js";
import { agentErrorRoutes, errorRoutes } from "./routes/errors.js";
import { logCaptureHook, ServerErrorSink } from "./error-log.js";
import { destructionRoutes } from "./routes/destructions.js";
import { RequestStats } from "./metrics.js";
import { reportRoutes } from "./routes/reports.js";
import { apiClientRoutes, extRoutes } from "./routes/ext.js";
import { manageRoutes } from "./routes/manage.js";
import { passwordResetRoutes } from "./routes/password-reset.js";
import { inviteRoutes } from "./routes/invites.js";
import { platformRoutes } from "./routes/platform.js";
import type { UserAuthOptions } from "./auth/user-token.js";
import type { AgentAuthOptions } from "./auth/agent-auth.js";

declare module "fastify" {
  interface FastifyRequest {
    companyScope?: CompanyScope;
  }
}

export interface AppDeps {
  /** Şimdiki an (testler için; varsayılan saat). Demo Day ve Kahve Ruleti süreleri buna göre işler. */
  saat?: () => Date;
  /** Çalışanın web hesabının adresi (WEB_PANEL_URL); masaüstü penceresi bağlantı koyar. */
  webPanelUrl?: string | null;
  /** Günlük mühürler: zaman damgası sunucusu tanımlı mı ve doğrulamada güvenilen TSA kökleri. */
  evidence?: { tsa: boolean; trusted: readonly pkijs.Certificate[] } | null;
  /** CRM kullanıcı token'ı doğrulaması; yoksa CRM uç noktaları 503 döner. */
  userAuth?: UserAuthOptions | null;
  /** Ajan kimlik doğrulaması (cihaz CA'sı + token); yoksa ajan uç noktaları 503 döner. */
  agentAuth?: AgentAuthOptions | null;
  /** Ek deposu ve virüs tarayıcısı; yoksa ek uç noktaları 503 döner. */
  attachments?: AttachmentDeps | null;
  /** Rapor aboneliklerinde özel ağ adreslerine ve http'ye izin (yalnızca geliştirme). */
  reportDeliveryAllowPrivate?: boolean;
  /** EKYP webhook'unun HMAC paylaşılan anahtarı; yoksa /hooks/ekyp 503 döner. */
  ekypHookSecret?: string | null;
  /** API hata oranı sayacı (GET /admin/health); verilmezse uygulama kendi sayacını kurar. */
  requestStats?: RequestStats;
  /** Ek deposuna ayrılan alan (bayt); varsayılan 200 GB. */
  attachmentQuotaBytes?: number;
  /** Paket deposundaki ajan sürüm bilgisi (Windows otomatik güncellemesi); yoksa güncelleme duyurulmaz. */
  agentUpdates?: UpdateManifest | null;
  /** Kurulum hazırlık listesi için: alarm e-postası ve yedek servisi tanımlı mı (sunucu ayarlarından). */
  readiness?: { alarmEmail: boolean; backupExpected: boolean };
  /** Sunucunun kendi hatalarının kaydı (Sistem → Hatalar); verilmezse uygulama kendininkini kurar. */
  errorSink?: ServerErrorSink;
  /**
   * Kabul edilen en eski ajan olayının yaşı (ms); varsayılan 14 gün (AGENT_EVENT_MAX_AGE_MS). Yalnızca
   * geçmiş tarihli sabit veriyle çalışan testler değiştirir.
   */
  agentEventMaxAgeMs?: number;
}

/** Şartname v2 → Operasyon: dosya deposu için 200 GB ayrılır. */
export const DEFAULT_ATTACHMENT_QUOTA_BYTES = 200 * 1024 ** 3;

/** İsteği yapanın dili: ajan ya da kullanıcı token'ındaki çalışanın tercihi, yoksa Accept-Language. */
async function istekDili(db: Db, req: FastifyRequest): Promise<Preferences["dil"]> {
  const id = req.authDevice?.employeeId ?? req.authUser?.employeeId;
  if (id) {
    try {
      const p = (await loadPreferences(db, [id])).get(id);
      if (p) return p.dil;
    } catch (err) {
      req.log.warn({ err }, "dil tercihi okunamadı");
    }
  }
  return dilBasligi(req.headers["accept-language"]);
}

export async function buildApp(db: Db, opts: FastifyServerOptions = {}, deps: AppDeps = {}) {
  // Günlükçüye error/fatal düzeyinde yazılan her şey (arka plan işleri dahil) hata kaydına da gider.
  const errorSink = deps.errorSink ?? new ServerErrorSink(db);
  if (opts.logger && typeof opts.logger === "object" && !("child" in opts.logger)) {
    opts = { ...opts, logger: { ...opts.logger, hooks: { logMethod: logCaptureHook(errorSink) } } as FastifyServerOptions["logger"] };
  }
  const app = Fastify(opts).withTypeProvider<ZodTypeProvider>();
  app.addHook("onClose", async () => {
    await errorSink.close();
  });
  // Company scope (db/company.ts): a request has none until authentication sets it. Reading the body can lose the
  // async context, so it is entered again before the handlers.
  app.addHook("onRequest", (req, _reply, done) => runInScope((req.companyScope = { company: null }), done));
  app.addHook("preValidation", (req, _reply, done) => runInScope(req.companyScope!, done));
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  // Bütün hatalar ortak biçimde döner: { hata, ayrinti? } (packages/api → ErrorResponse).
  app.setErrorHandler((err: FastifyError | HttpError, req, reply) => {
    if (err instanceof HttpError) return reply.code(err.statusCode).send({ hata: err.message });
    if ("validation" in err && err.validation) {
      return reply.code(400).send({ hata: "Geçersiz istek", ayrinti: err.validation.map((v) => `${v.instancePath || err.validationContext} ${v.message}`) });
    }
    const status = err.statusCode ?? 500;
    if (status >= 500) {
      // Hata kaydına istek bağlamıyla (rota, kişi, cihaz) yazılır; günlük kancası bu satırı atlar.
      // Anonim soru rotalarında kişi yazılmaz (routes/questions.ts).
      const anonim = req.routeOptions?.config?.anonim === true;
      errorSink.record(
        {
          kaynak: "SUNUCU",
          duzey: "HATA",
          bilesen: `${req.method} ${req.routeOptions?.url ?? "?"}`,
          mesaj: err.message || "beklenmeyen hata",
          ayrinti: { istek: req.id, durum: status, tur: err.name, yigin: err.stack?.split("\n").slice(0, 25).join("\n") },
        },
        anonim ? { employeeId: null, deviceId: null } : { employeeId: req.authUser?.employeeId ?? req.authDevice?.employeeId ?? null, deviceId: req.authDevice?.id ?? null },
      );
      req.log.error({ err, hata_kaydedildi: true }, "beklenmeyen hata");
      return reply.code(500).send({ hata: "Sunucu hatası" });
    }
    return reply.code(status).send({ hata: err.message });
  });

  const requestStats = deps.requestStats ?? new RequestStats();
  app.addHook("onResponse", async (_req, reply) => {
    requestStats.record(reply.statusCode);
  });

  // Hata metinleri isteği yapanın diline çevrilir (src/i18n.ts): çalışanın Ayarlar'daki dili,
  // kimliksiz istekte Accept-Language. Başarılı yanıtlara dokunulmaz.
  app.addHook("onSend", async (req, reply, payload) => {
    if (reply.statusCode < 400 || typeof payload !== "string" || !payload.includes('"hata"')) return payload;
    let govde: { hata?: unknown };
    try {
      govde = JSON.parse(payload) as { hata?: unknown };
    } catch {
      return payload;
    }
    if (typeof govde.hata !== "string") return payload;
    const dil = await istekDili(db, req);
    if (dil === "tr") return payload;
    return JSON.stringify({ ...govde, hata: cevirHata(govde.hata, dil) });
  });

  // Çok parçalı gövde yalnızca ek yüklemede kullanılır; dosya boyutu sınırı rota içinde verilir.
  await app.register(multipart, { limits: { fileSize: 25 * 1024 * 1024, files: 1, fields: 5 } });
  await app.register(swagger, {
    openapi: {
      openapi: "3.1.0",
      info: { title: "SyncHUB Zaman Servisi", version: SERVICE_VERSION },
      servers: [{ url: "/api/v1" }],
      components: {
        securitySchemes: {
          crmKullanici: {
            type: "http",
            scheme: "bearer",
            bearerFormat: "JWT",
            description: "CRM'in oturumdaki kullanıcı için ürettiği kısa ömürlü JWT (en fazla 15 dk)",
          },
          ajanToken: {
            type: "http",
            scheme: "bearer",
            bearerFormat: "JWT",
            description: "CRM cihaz akışıyla alınan erişim token'ı (azp = gtts-ajan, en fazla 1 saat)",
          },
          crmServis: {
            type: "http",
            scheme: "bearer",
            bearerFormat: "JWT",
            description: "CRM servis hesabının client credentials token'ı (azp = CRM_SYNC_CLIENT_ID, en fazla 1 saat)",
          },
          apiAnahtari: {
            type: "http",
            scheme: "bearer",
            description: "Dış sistem API anahtarı (gtts_…); genel müdürün tanımladığı istemciye aittir",
          },
          ekypImza: {
            type: "apiKey",
            in: "header",
            name: "X-EKYP-Signature",
            description: "sha256=<hex>: HMAC-SHA256(paylaşılan anahtar, `<X-EKYP-Timestamp>.<ham gövde>`)",
          },
          // OpenAPI 3.1 türü; @fastify/swagger tipleri yalnızca 3.0 türlerini tanıyor.
          cihazSertifikasi: {
            type: "mutualTLS",
            description: "Cihaz CA'sının imzaladığı istemci sertifikası; ters vekil doğrular ve iletir",
          } as unknown as { type: "http"; scheme: "mutualTLS" },
        },
      },
    },
    transform: jsonSchemaTransform,
  });

  await app.register(
    async (v1) => {
      await v1.register(healthRoutes(db));
      await v1.register(agentRegisterRoutes(db, deps.agentAuth ?? null));
      await v1.register(agentEventsRoutes(db, deps.agentAuth ?? null, { maxAgeMs: deps.agentEventMaxAgeMs }));
      await v1.register(agentConfigRoutes(db, deps.agentAuth ?? null, deps.agentUpdates ?? null));
      await v1.register(agentInputRoutes(db, deps.agentAuth ?? null));
      await v1.register(agentDayRoutes(db, deps.agentAuth ?? null));
      await v1.register(agentAppRoutes(db, deps.agentAuth ?? null, deps.webPanelUrl ?? null));
      await v1.register(agentFeedbackRoutes(db, deps.agentAuth ?? null));
      await v1.register(agentErrorRoutes(db, deps.agentAuth ?? null));
      await v1.register(agentLeaveRoutes(db, deps.agentAuth ?? null));
      await v1.register(agentNotificationRoutes(db, deps.agentAuth ?? null));
      await v1.register(agentAttachmentRoutes(db, deps.agentAuth ?? null, deps.attachments ?? null));
      await v1.register(agentEkypRoutes(db, deps.agentAuth ?? null));
      await v1.register(meRoutes(db, deps.userAuth ?? null, deps.webPanelUrl ?? null));
      await v1.register(feedbackRoutes(db, deps.userAuth ?? null));
      await v1.register(errorRoutes(db, deps.userAuth ?? null));
      await v1.register(presenceRoutes(db, deps.userAuth ?? null));
      await v1.register(planRoutes(db, deps.userAuth ?? null));
      await v1.register(taskRoutes(db, deps.userAuth ?? null));
      await v1.register(summaryRoutes(db, deps.userAuth ?? null));
      await v1.register(approvalRoutes(db, deps.userAuth ?? null));
      await v1.register(overtimeRoutes(db, deps.userAuth ?? null));
      await v1.register(shiftRoutes(db, deps.userAuth ?? null));
      await v1.register(exceptionRoutes(db, deps.userAuth ?? null));
      await v1.register(timesheetRoutes(db, deps.userAuth ?? null));
      await v1.register(recognitionRoutes(db, deps.userAuth ?? null));
      await v1.register(questionRoutes(db, deps.userAuth ?? null));
      await v1.register(workRoutes(db, deps.userAuth ?? null));
      await v1.register(achievementRoutes(db, deps.userAuth ?? null));
      await v1.register(payoutRoutes(db, deps.userAuth ?? null));
      await v1.register(marketingRoutes(db, deps.userAuth ?? null));
      await v1.register(marketingSalesRoutes(db, deps.userAuth ?? null));
      await v1.register(marketingListingRoutes(db, deps.userAuth ?? null));
      await v1.register(coffeeRoutes(db, deps.userAuth ?? null, deps.saat ?? (() => new Date())));
      await v1.register(demoDayRoutes(db, deps.userAuth ?? null, deps.saat ?? (() => new Date())));
      await v1.register(leaveRoutes(db, deps.userAuth ?? null));
      await v1.register(holidayRoutes(db, deps.userAuth ?? null));
      await v1.register(notificationRoutes(db, deps.userAuth ?? null));
      await v1.register(attachmentRoutes(db, deps.userAuth ?? null, deps.attachments ?? null));
      await v1.register(syncRoutes(db, deps.userAuth ?? null));
      await v1.register(destructionRoutes(db, deps.userAuth ?? null));
      await v1.register(adminRoutes(db, deps.userAuth ?? null, {
        stats: requestStats,
        quotaBytes: deps.attachmentQuotaBytes ?? DEFAULT_ATTACHMENT_QUOTA_BYTES,
        updates: deps.agentUpdates ?? null,
        evidence: deps.evidence ?? { tsa: false, trusted: [] },
        readiness: {
          alarmEmail: deps.readiness?.alarmEmail ?? false,
          backupExpected: deps.readiness?.backupExpected ?? false,
          virusScan: !deps.attachments ? null : deps.attachments.scanner === noScanner ? "yok" : "clamav",
        },
      }));
      await v1.register(reportRoutes(db, deps.userAuth ?? null));
      await v1.register(apiClientRoutes(db, deps.userAuth ?? null));
      await v1.register(manageRoutes(db, deps.userAuth ?? null));
      await v1.register(passwordResetRoutes(db, deps.userAuth ?? null));
      await v1.register(inviteRoutes(db, deps.userAuth ?? null));
      await v1.register(platformRoutes(db, deps.userAuth ?? null));
      await v1.register(ekypHookRoutes(db, deps.ekypHookSecret ?? null, deps.agentUpdates ?? null));
      await v1.register(extRoutes(db, { allowPrivateTargets: deps.reportDeliveryAllowPrivate ?? false }));
      // Masaüstünden web rotaları (auth/device-user.ts): aynı rotalar, kişiyi cihaz kimliği belirler. OpenAPI'de
      // ayrıca yazılmaz (belgeleri web rotalarınınkiyle aynı); pencereler yalnızca ajanın izin verdiği yollara ulaşır.
      await v1.register(
        async (web) => {
          web.addHook("onRoute", (r) => {
            r.schema = { ...r.schema, hide: true };
          });
          web.addHook("preHandler", requireDeviceUser(db, deps.agentAuth ?? null));
          await web.register(leaveRoutes(db, deps.userAuth ?? null));
          await web.register(approvalRoutes(db, deps.userAuth ?? null));
          await web.register(overtimeRoutes(db, deps.userAuth ?? null));
          await web.register(workRoutes(db, deps.userAuth ?? null));
          await web.register(presenceRoutes(db, deps.userAuth ?? null));
          await web.register(recognitionRoutes(db, deps.userAuth ?? null));
          await web.register(questionRoutes(db, deps.userAuth ?? null));
          await web.register(achievementRoutes(db, deps.userAuth ?? null));
          await web.register(meRoutes(db, deps.userAuth ?? null, deps.webPanelUrl ?? null));
        },
        { prefix: "/agent/web" },
      );
    },
    { prefix: "/api/v1" },
  );

  return app;
}
