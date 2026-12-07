/**
 * Sorun bildirimleri: çalışan masaüstü uygulamasından (POST /agent/feedback, ajan tanılama ekler) ya da
 * panelden (POST /me/feedback) bir sorunu yazar; sistem yöneticisi GET /admin/feedback ile görür ve
 * kapatır. Kapatılınca bildiren kişiye (kendi dilinde, kapanış notuyla) bildirim gider: masaüstü bildirim
 * kutusu ve panel. Kişi başına günde en fazla 10 bildirim.
 */
import { sql } from "drizzle-orm";
import { z } from "zod";
import type { FastifyRequest } from "fastify";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import {
  AdminIssueCloseRequest,
  AdminIssueReportsQuery,
  AdminIssueReportsResponse,
  ErrorResponse,
  IssueIdParams,
  IssueReportCreated,
  IssueReportRequest,
} from "@gtts/api";
import { queryRows, type Db } from "../db/client.js";
import { requireDevice, type AgentAuthOptions } from "../auth/agent-auth.js";
import { requireUser, type UserAuthOptions } from "../auth/user-token.js";
import { HttpError } from "../http-error.js";
import { loadPreferences } from "../preferences.js";

const DAILY_LIMIT = 10;
const DIAGNOSTICS_MAX = 60_000;

async function createReport(
  db: Db,
  r: { employeeId: string; deviceId: string | null; kaynak: "MASAUSTU" | "PANEL"; aciklama: string; tanilama?: Record<string, unknown> },
) {
  const tanilama = JSON.stringify(r.tanilama ?? {});
  if (tanilama.length > DIAGNOSTICS_MAX) throw new HttpError(413, "Tanılama bilgisi çok büyük");
  const [sayi] = await queryRows<{ n: number }>(
    db,
    sql`SELECT count(*)::int AS n FROM issue_reports WHERE employee_id = ${r.employeeId} AND olusturma > now() - interval '1 day'`,
  );
  if ((sayi?.n ?? 0) >= DAILY_LIMIT) throw new HttpError(429, "Bugünkü sorun bildirme sınırı doldu (günde 10); acil bir durum yöneticiye doğrudan iletilebilir");
  const [row] = await queryRows<{ id: string }>(
    db,
    sql`INSERT INTO issue_reports (employee_id, device_id, kaynak, aciklama, tanilama)
        VALUES (${r.employeeId}, ${r.deviceId}, ${r.kaynak}, ${r.aciklama}, ${tanilama}::jsonb) RETURNING id`,
  );
  return { id: row!.id };
}

/** POST /agent/feedback: masaüstü uygulaması (cihaz sertifikası + ajan token'ı). */
export const agentFeedbackRoutes = (db: Db, auth: AgentAuthOptions | null): FastifyPluginAsyncZod =>
  async (app) => {
    app.addHook("preHandler", requireDevice(db, auth));
    app.post(
      "/agent/feedback",
      {
        schema: {
          tags: ["ajan"],
          summary: "Sorun bildir (masaüstü): açıklama ve ajanın eklediği tanılama bilgisi",
          security: [{ cihazSertifikasi: [], ajanToken: [] }],
          body: IssueReportRequest,
          response: { 201: IssueReportCreated, 401: ErrorResponse, 403: ErrorResponse, 413: ErrorResponse, 429: ErrorResponse },
        },
      },
      async (req, reply) => {
        const d = req.authDevice!;
        const created = await createReport(db, { employeeId: d.employeeId, deviceId: d.id, kaynak: "MASAUSTU", ...req.body });
        return reply.code(201).send(created);
      },
    );
  };

/** POST /me/feedback (panel) ve yönetici uçları. */
export const feedbackRoutes = (db: Db, auth: UserAuthOptions | null): FastifyPluginAsyncZod =>
  async (app) => {
    app.addHook("preHandler", requireUser(db, auth));
    const admin = async (req: FastifyRequest) => {
      if (!req.authUser?.roller.has("SISTEM_YONETICISI")) throw new HttpError(403, "Bu işlem için sistem yöneticisi rolü gerekli");
    };

    app.post(
      "/me/feedback",
      {
        schema: {
          tags: ["benim günüm"],
          summary: "Sorun bildir (panel): açıklama ve tarayıcı bilgisi",
          security: [{ crmKullanici: [] }],
          body: IssueReportRequest,
          response: { 201: IssueReportCreated, 401: ErrorResponse, 413: ErrorResponse, 429: ErrorResponse },
        },
      },
      async (req, reply) => {
        const created = await createReport(db, { employeeId: req.authUser!.employeeId, deviceId: null, kaynak: "PANEL", ...req.body });
        return reply.code(201).send(created);
      },
    );

    app.get(
      "/admin/feedback",
      {
        preHandler: admin,
        schema: {
          tags: ["yönetim"],
          summary: "Sorun bildirimleri (varsayılan: açık olanlar), en yeni önce, en fazla 200",
          security: [{ crmKullanici: [] }],
          querystring: AdminIssueReportsQuery,
          response: { 200: AdminIssueReportsResponse, 401: ErrorResponse, 403: ErrorResponse },
        },
      },
      async (req) => {
        const acik = req.query.durum === "ACIK";
        const rows = await queryRows<{
          id: string; employee_id: string; crm_personel_id: string; ad_soyad: string | null;
          device_id: string | null; cihaz_adi: string | null; platform: "windows" | "macos" | "linux" | null; ajan_surumu: string | null;
          kaynak: "MASAUSTU" | "PANEL"; aciklama: string; tanilama: Record<string, unknown>; olusturma: Date;
          kapanis_zamani: Date | null; kapatan_ad: string | null; kapanis_notu: string | null;
        }>(
          db,
          sql`SELECT r.id, r.employee_id, e.crm_personel_id, e.ad_soyad, r.device_id, d.cihaz_adi, d.platform, d.ajan_surumu,
                     r.kaynak, r.aciklama, r.tanilama, r.olusturma, r.kapanis_zamani,
                     coalesce(k.ad_soyad, k.crm_personel_id) AS kapatan_ad, r.kapanis_notu
              FROM issue_reports r
              JOIN employees e ON e.id = r.employee_id
              LEFT JOIN devices d ON d.id = r.device_id
              LEFT JOIN employees k ON k.id = r.kapatan
              WHERE ${acik ? sql`r.kapanis_zamani IS NULL` : sql`true`}
              ORDER BY r.olusturma DESC LIMIT 200`,
        );
        const [sayi] = await queryRows<{ n: number }>(db, sql`SELECT count(*)::int AS n FROM issue_reports WHERE kapanis_zamani IS NULL`);
        return {
          bildirimler: rows.map((r) => ({
            id: r.id,
            kisi: { employee_id: r.employee_id, crm_personel_id: r.crm_personel_id, ad_soyad: r.ad_soyad },
            cihaz: r.device_id && r.platform ? { id: r.device_id, cihaz_adi: r.cihaz_adi, platform: r.platform, ajan_surumu: r.ajan_surumu } : null,
            kaynak: r.kaynak,
            aciklama: r.aciklama,
            tanilama: r.tanilama,
            olusturma: r.olusturma.toISOString(),
            kapanis: r.kapanis_zamani ? { zaman: r.kapanis_zamani.toISOString(), kapatan: r.kapatan_ad, not: r.kapanis_notu } : null,
          })),
          acik_sayisi: sayi?.n ?? 0,
        };
      },
    );

    app.post(
      "/admin/feedback/:id/close",
      {
        preHandler: admin,
        schema: {
          tags: ["yönetim"],
          summary: "Sorun bildirimini kapat (isteğe bağlı not)",
          security: [{ crmKullanici: [] }],
          params: IssueIdParams,
          body: AdminIssueCloseRequest,
          response: { 204: z.null(), 401: ErrorResponse, 403: ErrorResponse, 404: ErrorResponse, 409: ErrorResponse },
        },
      },
      async (req, reply) => {
        const [r] = await queryRows<{ kapali: boolean; employee_id: string; aciklama: string }>(
          db,
          sql`SELECT kapanis_zamani IS NOT NULL AS kapali, employee_id, aciklama FROM issue_reports WHERE id = ${req.params.id}`,
        );
        if (!r) throw new HttpError(404, "Bildirim bulunamadı");
        if (r.kapali) throw new HttpError(409, "Bildirim zaten kapalı");
        const not = req.body.not || null;
        const dil = (await loadPreferences(db, [r.employee_id])).get(r.employee_id)?.dil ?? "tr";
        const ozet = r.aciklama.length > 120 ? `${r.aciklama.slice(0, 119)}…` : r.aciklama;
        const baslik = dil === "en" ? "Your problem report was closed" : "Sorun bildiriminiz kapatıldı";
        const govde = not ? `${not} · ${ozet}` : ozet;
        await db.transaction(async (tx) => {
          const res = await tx.execute(sql`
            UPDATE issue_reports SET kapanis_zamani = now(), kapatan = ${req.authUser!.employeeId}, kapanis_notu = ${not}
            WHERE id = ${req.params.id} AND kapanis_zamani IS NULL`);
          if (!res.rowCount) throw new HttpError(409, "Bildirim zaten kapalı");
          await tx.execute(sql`
            INSERT INTO notifications (alici_id, tur, anahtar, baslik, govde, baglanti)
            VALUES (${r.employee_id}, 'SORUN_BILDIRIMI', ${`sorun-bildirimi:${req.params.id}`}, ${baslik}, ${govde.slice(0, 1000)},
                    ${JSON.stringify({ ekran: "sorun-bildirimleri", bildirim_id: req.params.id })}::jsonb)
            ON CONFLICT (alici_id, anahtar) DO NOTHING`);
        });
        return reply.code(204).send(null);
      },
    );
  };
