/**
 * Anlık bildirimler: CRM için GET /notifications ve POST /notifications/read; ajan için
 * GET /agent/notifications (tepside masaüstü bildirimi). Bildirimleri jobs/notifications üretir.
 */
import { sql } from "drizzle-orm";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import {
  AgentNotificationsQuery,
  AgentNotificationsResponse,
  ErrorResponse,
  NotificationsQuery,
  NotificationsRead,
  NotificationsReadResponse,
  NotificationsResponse,
} from "@gtts/api";
import { queryRows, withViewer, type Db } from "../db/client.js";
import { requireUser, type UserAuthOptions } from "../auth/user-token.js";
import { requireDevice, type AgentAuthOptions } from "../auth/agent-auth.js";

/** Ajan yalnızca son 24 saatin okunmamış bildirimlerini gösterir. */
const AGENT_WINDOW_HOURS = 24;
const AGENT_LIMIT = 20;

type Row = {
  id: string;
  tur: "ISTISNA" | "TATIL_TAKVIMI";
  baslik: string;
  govde: string;
  baglanti: Record<string, unknown>;
  olusturma: Date;
  okundu: Date | null;
};

async function unreadCount(db: Db, employeeId: string): Promise<number> {
  const [r] = await queryRows<{ n: number }>(
    db,
    sql`SELECT count(*)::int AS n FROM notifications WHERE alici_id = ${employeeId} AND okundu IS NULL`,
  );
  return r?.n ?? 0;
}

export const notificationRoutes = (db: Db, auth: UserAuthOptions | null): FastifyPluginAsyncZod =>
  async (app) => {
    app.addHook("preHandler", requireUser(db, auth));

    app.get(
      "/notifications",
      {
        schema: {
          tags: ["bildirim"],
          summary: "Bildirimlerim",
          description:
            "İzleyenin bildirimleri, yeniden eskiye (90 gün). İstisnalar en yakın yöneticiye ve vekillerine, yasal sınırlar " +
            "İK'ya da gider; onaylanmamış tatil takvimi İK'ya haftada bir hatırlatılır.",
          security: [{ crmKullanici: [] }],
          querystring: NotificationsQuery,
          response: { 200: NotificationsResponse, 400: ErrorResponse, 401: ErrorResponse, 403: ErrorResponse, 503: ErrorResponse },
        },
      },
      async (req) => {
        const user = req.authUser!;
        const { okunmamis, limit } = req.query;
        const rows = await withViewer(db, { employeeId: user.employeeId, ik: user.roller.has("IK") }, (v) =>
          queryRows<Row>(
            v,
            sql`SELECT id, tur, baslik, govde, baglanti, olusturma, okundu FROM notifications
                WHERE alici_id = gtts_izleyen() AND (${okunmamis ?? false} = false OR okundu IS NULL)
                ORDER BY sira DESC LIMIT ${limit}`,
          ),
        );
        return {
          bildirimler: rows.map((r) => ({
            ...r,
            olusturma: r.olusturma.toISOString(),
            okundu: r.okundu?.toISOString() ?? null,
          })),
          okunmamis_sayisi: await unreadCount(db, user.employeeId),
        };
      },
    );

    app.post(
      "/notifications/read",
      {
        schema: {
          tags: ["bildirim"],
          summary: "Bildirimleri okundu işaretle",
          description: "Okunan bildirim ajanda da bir daha gösterilmez.",
          security: [{ crmKullanici: [] }],
          body: NotificationsRead,
          response: { 200: NotificationsReadResponse, 400: ErrorResponse, 401: ErrorResponse, 403: ErrorResponse, 503: ErrorResponse },
        },
      },
      async (req) => {
        const user = req.authUser!;
        const { idler, hepsi } = req.body;
        const res = await db.execute(sql`
          UPDATE notifications SET okundu = now()
          WHERE alici_id = ${user.employeeId} AND okundu IS NULL
            AND (${hepsi ?? false} OR id = ANY(${sql.param(idler ?? [])}::uuid[]))`);
        return { isaretlenen: res.rowCount ?? 0, okunmamis_sayisi: await unreadCount(db, user.employeeId) };
      },
    );
  };

export const agentNotificationRoutes = (db: Db, auth: AgentAuthOptions | null): FastifyPluginAsyncZod =>
  async (app) => {
    app.get(
      "/agent/notifications",
      {
        preHandler: requireDevice(db, auth),
        schema: {
          tags: ["ajan"],
          summary: "Tepside gösterilecek yeni bildirimler",
          description:
            "Ajan dakikada bir çağırır ve `imlec`i bir sonraki çağrıda `sonra` olarak gönderir. `sonra` verilmezse liste boş " +
            "döner (ilk açılışta eski bildirimler gösterilmez). Okunmuş ve 24 saatten eski bildirimler dönmez.",
          security: [{ cihazSertifikasi: [], ajanToken: [] }],
          querystring: AgentNotificationsQuery,
          response: { 200: AgentNotificationsResponse, 400: ErrorResponse, 401: ErrorResponse, 403: ErrorResponse, 503: ErrorResponse },
        },
      },
      async (req) => {
        const me = req.authDevice!.employeeId;
        const { sonra } = req.query;
        const [son] = await queryRows<{ sira: string | null }>(
          db,
          sql`SELECT max(sira)::text AS sira FROM notifications WHERE alici_id = ${me}`,
        );
        const enSon = Number(son?.sira ?? 0);
        if (sonra === undefined) return { bildirimler: [], imlec: enSon };
        const rows = await queryRows<{ id: string; tur: "ISTISNA" | "TATIL_TAKVIMI"; baslik: string; govde: string; sira: string }>(
          db,
          sql`SELECT id, tur, baslik, govde, sira::text FROM notifications
              WHERE alici_id = ${me} AND sira > ${sonra} AND okundu IS NULL
                AND olusturma > now() - make_interval(hours => ${AGENT_WINDOW_HOURS})
              ORDER BY sira LIMIT ${AGENT_LIMIT}`,
        );
        // Sınıra takıldıysa imleç son gösterilende kalır; kalanlar bir sonraki çağrıda gelir. En büyük sıra
        // listeden önce okunur: arada eklenen bildirim listeye girer ya da imlecin ötesinde kalır, kaybolmaz.
        const sonGosterilen = rows.length > 0 ? Number(rows[rows.length - 1]!.sira) : 0;
        const imlec = rows.length === AGENT_LIMIT ? sonGosterilen : Math.max(enSon, sonra, sonGosterilen);
        return { bildirimler: rows.map(({ sira: _s, ...r }) => r), imlec };
      },
    );
  };
