/**
 * Hata kaydı uçları: masaüstü (POST /agent/errors; ajan kendi, tepsinin ve pencerelerin hatalarını toplu
 * gönderir), panel (POST /me/errors; tarayıcıda yakalanan hatalar) ve sistem yöneticisi (GET /admin/errors,
 * GET /admin/errors/:parmak_izi, POST /admin/errors/:parmak_izi/resolve). Kurallar: src/error-log.ts.
 */
import { sql } from "drizzle-orm";
import { z } from "zod";
import type { FastifyRequest } from "fastify";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import {
  AdminErrorDetailResponse,
  AdminErrorResolveRequest,
  AdminErrorsQuery,
  AdminErrorsResponse,
  AgentErrorsRequest,
  ErrorFingerprintParams,
  ErrorResponse,
  ErrorsAccepted,
  PanelErrorsRequest,
  type ErrorGroup,
} from "@gtts/api";
import { queryRows, type Db } from "../db/client.js";
import { requireDevice, type AgentAuthOptions } from "../auth/agent-auth.js";
import { requireUser, type UserAuthOptions } from "../auth/user-token.js";
import { HttpError } from "../http-error.js";
import { recordErrors, type ErrorLevel, type ErrorSource } from "../error-log.js";

/** POST /agent/errors: cihaz sertifikası + ajan token'ı. */
export const agentErrorRoutes = (db: Db, auth: AgentAuthOptions | null): FastifyPluginAsyncZod =>
  async (app) => {
    app.addHook("preHandler", requireDevice(db, auth));
    app.post(
      "/agent/errors",
      {
        schema: {
          tags: ["ajan"],
          summary: "Masaüstü uygulamasının hataları (ajan servisi, tepsi, pencereler), toplu",
          description:
            "Ajan WARN/ERROR günlük satırlarını, çökmeleri (bir sonraki açılışta) ve tepsi ile pencerelerden gelen hataları birleştirip dakikada bir gönderir. Sürüm ve işletim sistemini ajan ekler.",
          security: [{ cihazSertifikasi: [], ajanToken: [] }],
          body: AgentErrorsRequest,
          response: { 200: ErrorsAccepted, 400: ErrorResponse, 401: ErrorResponse, 403: ErrorResponse },
        },
      },
      async (req) => {
        const d = req.authDevice!;
        const [cihaz] = await queryRows<{ ajan_surumu: string | null }>(db, sql`SELECT ajan_surumu FROM devices WHERE id = ${d.id}`);
        return recordErrors(
          db,
          {
            anahtar: `device:${d.id}`,
            deviceId: d.id,
            employeeId: d.employeeId,
            surum: req.body.surum ?? cihaz?.ajan_surumu ?? null,
            platform: req.body.isletim_sistemi ?? d.platform ?? null,
          },
          req.body.hatalar.map((h) => ({ ...h, zaman: new Date(h.zaman) })),
        );
      },
    );
  };

interface GroupRow {
  parmak_izi: string;
  kaynak: ErrorSource;
  duzey: ErrorLevel;
  bilesen: string;
  mesaj: string;
  adet: number;
  cihaz_sayisi: number;
  kisi_sayisi: number;
  ilk_zaman: Date;
  son_zaman: Date;
  surumler: string[] | null;
  cozum_zamani: Date | null;
  cozen: string | null;
  cozum_notu: string | null;
}

/** Grupların sorgusu; `kosul` satır filtresidir (gün aralığı, kaynak, parmak izi). */
const groupQuery = (kosul: ReturnType<typeof sql>) => sql`
  WITH g AS (
    SELECT r.parmak_izi,
           (array_agg(r.kaynak ORDER BY r.son_zaman DESC))[1] AS kaynak,
           (array_agg(r.duzey ORDER BY r.son_zaman DESC))[1] AS duzey,
           (array_agg(r.bilesen ORDER BY r.son_zaman DESC))[1] AS bilesen,
           (array_agg(r.mesaj ORDER BY r.son_zaman DESC))[1] AS mesaj,
           sum(r.adet)::int AS adet,
           count(DISTINCT r.device_id)::int AS cihaz_sayisi,
           count(DISTINCT r.employee_id)::int AS kisi_sayisi,
           min(r.ilk_zaman) AS ilk_zaman, max(r.son_zaman) AS son_zaman,
           array_remove(array_agg(DISTINCT r.surum), NULL) AS surumler
    FROM error_reports r WHERE ${kosul}
    GROUP BY r.parmak_izi
  )
  SELECT g.*, c.zaman AS cozum_zamani, coalesce(e.ad_soyad, e.crm_personel_id) AS cozen, c.notu AS cozum_notu
  FROM g LEFT JOIN error_resolutions c ON c.parmak_izi = g.parmak_izi LEFT JOIN employees e ON e.id = c.cozen`;

const SEVERITY: Record<ErrorLevel, number> = { COKME: 3, HATA: 2, UYARI: 1 };

/** Sürümleri yeniden eskiye sıralar (0.1.123 > 0.1.99). */
const byVersionDesc = (a: string, b: string) => b.localeCompare(a, "en", { numeric: true });

function toGroup(r: GroupRow): ErrorGroup {
  const cozuldu = r.cozum_zamani && r.son_zaman <= r.cozum_zamani;
  return {
    parmak_izi: r.parmak_izi,
    kaynak: r.kaynak,
    duzey: r.duzey,
    bilesen: r.bilesen,
    mesaj: r.mesaj,
    adet: r.adet,
    cihaz_sayisi: r.cihaz_sayisi,
    kisi_sayisi: r.kisi_sayisi,
    ilk_zaman: r.ilk_zaman.toISOString(),
    son_zaman: r.son_zaman.toISOString(),
    surumler: [...(r.surumler ?? [])].sort(byVersionDesc),
    cozuldu: cozuldu ? { zaman: r.cozum_zamani!.toISOString(), cozen: r.cozen, not: r.cozum_notu } : null,
    yeniden_cikti: !!r.cozum_zamani && r.son_zaman > r.cozum_zamani,
  };
}

/** Açık grup sayısı ve son 24 saatteki hata sayısı (sistem sağlığı da kullanır). */
export async function errorCounts(db: Db, now = new Date()): Promise<{ acik_grup: number; son_24_saat: number; cokme_24_saat: number }> {
  const [row] = await queryRows<{ acik_grup: number; son_24_saat: number; cokme_24_saat: number }>(
    db,
    sql`SELECT
          (SELECT count(*)::int FROM (
             SELECT r.parmak_izi FROM error_reports r LEFT JOIN error_resolutions c ON c.parmak_izi = r.parmak_izi
             GROUP BY r.parmak_izi, c.zaman HAVING c.zaman IS NULL OR max(r.son_zaman) > c.zaman) x) AS acik_grup,
          (SELECT coalesce(sum(adet), 0)::int FROM error_reports
             WHERE son_zaman >= ${now.toISOString()}::timestamptz - interval '24 hours') AS son_24_saat,
          (SELECT coalesce(sum(adet), 0)::int FROM error_reports
             WHERE duzey = 'COKME' AND son_zaman >= ${now.toISOString()}::timestamptz - interval '24 hours') AS cokme_24_saat`,
  );
  return row ?? { acik_grup: 0, son_24_saat: 0, cokme_24_saat: 0 };
}

/** POST /me/errors (panel) ve yönetici uçları. */
export const errorRoutes = (db: Db, auth: UserAuthOptions | null): FastifyPluginAsyncZod =>
  async (app) => {
    app.addHook("preHandler", requireUser(db, auth));
    const admin = async (req: FastifyRequest) => {
      if (!req.authUser?.roller.has("SISTEM_YONETICISI")) throw new HttpError(403, "Bu işlem için sistem yöneticisi rolü gerekli");
    };
    const security = [{ crmKullanici: [] }];

    app.post(
      "/me/errors",
      {
        schema: {
          tags: ["benim günüm"],
          summary: "Panelin tarayıcıda yakaladığı hatalar (yakalanmamış istisna, başarısız yükleme)",
          security,
          body: PanelErrorsRequest,
          response: { 200: ErrorsAccepted, 400: ErrorResponse, 401: ErrorResponse },
        },
      },
      async (req) => {
        const me = req.authUser!.employeeId;
        // Panel deneme CRM'i üzerinden gelir: tarayıcıyı panel ayrıntıda verir, yoksa istek başlığı.
        const verilen = req.body.hatalar.map((h) => h.ayrinti?.tarayici).find((t): t is string => typeof t === "string");
        const tarayici = (verilen ?? String(req.headers["user-agent"] ?? "")).slice(0, 200) || null;
        return recordErrors(
          db,
          { anahtar: `kisi:${me}`, employeeId: me, platform: tarayici },
          req.body.hatalar.map((h) => ({ ...h, kaynak: "PANEL" as const, zaman: new Date(h.zaman) })),
        );
      },
    );

    app.get(
      "/admin/errors",
      {
        preHandler: admin,
        schema: {
          tags: ["yönetim"],
          summary: "Hata kaydı: gruplar (aynı hata tek satır), en ağır ve en yeni önce, en fazla 300",
          security,
          querystring: AdminErrorsQuery,
          response: { 200: AdminErrorsResponse, 401: ErrorResponse, 403: ErrorResponse },
        },
      },
      async (req) => {
        const q = req.query;
        const now = new Date();
        const rows = await queryRows<GroupRow>(
          db,
          groupQuery(sql`r.son_zaman >= ${now.toISOString()}::timestamptz - make_interval(days => ${q.gun})
                         AND ${q.kaynak ? sql`r.kaynak = ${q.kaynak}` : sql`true`}`),
        );
        const gruplar = rows
          .map(toGroup)
          .filter((g) => q.durum === "TUMU" || !g.cozuldu)
          .sort((a, b) => SEVERITY[b.duzey] - SEVERITY[a.duzey] || b.son_zaman.localeCompare(a.son_zaman))
          .slice(0, 300);
        const { acik_grup, son_24_saat } = await errorCounts(db, now);
        return { gruplar, acik_grup, son_24_saat };
      },
    );

    app.get(
      "/admin/errors/:parmak_izi",
      {
        preHandler: admin,
        schema: {
          tags: ["yönetim"],
          summary: "Bir hata grubunun cihaz ve gün bazında kayıtları (ayrıntı, yığın izi, sürüm)",
          security,
          params: ErrorFingerprintParams,
          response: { 200: AdminErrorDetailResponse, 401: ErrorResponse, 403: ErrorResponse, 404: ErrorResponse },
        },
      },
      async (req) => {
        const iz = req.params.parmak_izi;
        const [grup] = await queryRows<GroupRow>(db, groupQuery(sql`r.parmak_izi = ${iz}`));
        if (!grup) throw new HttpError(404, "Hata kaydı bulunamadı");
        const rows = await queryRows<{
          gun: string; ilk_zaman: Date; son_zaman: Date; adet: number; mesaj: string; ayrinti: Record<string, unknown>;
          surum: string | null; platform: string | null; device_id: string | null; cihaz_adi: string | null; cihaz_platform: string | null;
          employee_id: string | null; crm_personel_id: string | null; ad_soyad: string | null;
        }>(
          db,
          sql`SELECT r.gun::text, r.ilk_zaman, r.son_zaman, r.adet, r.mesaj, r.ayrinti, r.surum, r.platform,
                     r.device_id, d.cihaz_adi, d.platform AS cihaz_platform, r.employee_id, e.crm_personel_id, e.ad_soyad
              FROM error_reports r LEFT JOIN devices d ON d.id = r.device_id LEFT JOIN employees e ON e.id = r.employee_id
              WHERE r.parmak_izi = ${iz} ORDER BY r.son_zaman DESC LIMIT 200`,
        );
        return {
          grup: toGroup(grup),
          kayitlar: rows.map((r) => ({
            gun: r.gun,
            ilk_zaman: r.ilk_zaman.toISOString(),
            son_zaman: r.son_zaman.toISOString(),
            adet: r.adet,
            mesaj: r.mesaj,
            ayrinti: r.ayrinti,
            surum: r.surum,
            platform: r.platform,
            cihaz: r.device_id && r.cihaz_platform ? { id: r.device_id, cihaz_adi: r.cihaz_adi, platform: r.cihaz_platform } : null,
            kisi: r.employee_id && r.crm_personel_id ? { employee_id: r.employee_id, crm_personel_id: r.crm_personel_id, ad_soyad: r.ad_soyad } : null,
          })),
        };
      },
    );

    app.post(
      "/admin/errors/:parmak_izi/resolve",
      {
        preHandler: admin,
        schema: {
          tags: ["yönetim"],
          summary: "Hata grubunu çözüldü işaretle (isteğe bağlı not); yeniden görülürse açık sayılır",
          security,
          params: ErrorFingerprintParams,
          body: AdminErrorResolveRequest,
          response: { 204: z.null(), 401: ErrorResponse, 403: ErrorResponse, 404: ErrorResponse },
        },
      },
      async (req, reply) => {
        const iz = req.params.parmak_izi;
        const [var_] = await queryRows<{ n: number }>(db, sql`SELECT count(*)::int AS n FROM error_reports WHERE parmak_izi = ${iz}`);
        if (!var_?.n) throw new HttpError(404, "Hata kaydı bulunamadı");
        await db.execute(sql`
          INSERT INTO error_resolutions (parmak_izi, cozen, notu) VALUES (${iz}, ${req.authUser!.employeeId}, ${req.body.not || null})
          ON CONFLICT (sirket_id, parmak_izi) DO UPDATE SET cozen = EXCLUDED.cozen, zaman = now(), notu = EXCLUDED.notu`);
        return reply.code(204).send(null);
      },
    );

    app.delete(
      "/admin/errors/:parmak_izi/resolve",
      {
        preHandler: admin,
        schema: {
          tags: ["yönetim"],
          summary: "Çözüldü işaretini kaldır",
          security,
          params: ErrorFingerprintParams,
          response: { 204: z.null(), 401: ErrorResponse, 403: ErrorResponse },
        },
      },
      async (req, reply) => {
        await db.execute(sql`DELETE FROM error_resolutions WHERE parmak_izi = ${req.params.parmak_izi}`);
        return reply.code(204).send(null);
      },
    );
  };
