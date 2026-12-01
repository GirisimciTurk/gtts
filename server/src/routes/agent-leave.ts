/**
 * Ajan (tepsi) üzerinden izin: çalışan yalnızca kendi adına talep açar, taleplerini görür ve geri
 * çeker / başlamamış onaylı iznini iptal eder. Kurallar CRM uçlarıyla aynıdır (src/routes/leave.ts).
 * Rapor belgesi yükleme ekler gelince eklenecek.
 */
import { sql } from "drizzle-orm";
import { z } from "zod";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { AgentLeaveResponse, DecisionParams, ErrorResponse, LeaveCancelRequest, LeaveRequestCreate } from "@gtts/api";
import { queryRows, type Db } from "../db/client.js";
import { HttpError } from "../http-error.js";
import { requireDevice, type AgentAuthOptions } from "../auth/agent-auth.js";
import { balanceAfterPending, cancelLeave, leaveBalance, ownLeaves, submitLeave } from "./leave.js";

const errors = { 400: ErrorResponse, 401: ErrorResponse, 403: ErrorResponse, 404: ErrorResponse, 409: ErrorResponse, 503: ErrorResponse };
const security = [{ cihazSertifikasi: [], ajanToken: [] }];

export const agentLeaveRoutes = (db: Db, auth: AgentAuthOptions | null): FastifyPluginAsyncZod =>
  async (app) => {
    app.addHook("preHandler", requireDevice(db, auth));

    const state = async (employeeId: string) => ({
      turler: await queryRows<z.infer<typeof AgentLeaveResponse>["turler"][number]>(
        db,
        sql`SELECT id, ad, birim, bakiyeden_duser, ozel_nitelikli FROM leave_types WHERE aktif ORDER BY id`,
      ),
      izinler: await ownLeaves(db, employeeId),
      bakiye_gun: (await leaveBalance(db, employeeId)).bakiye_gun,
      bakiye_sonrasi_gun: await balanceAfterPending(db, employeeId),
    });

    app.get(
      "/agent/leave",
      { schema: { tags: ["ajan"], summary: "İzin türleri, taleplerim ve bakiyem", security, response: { 200: AgentLeaveResponse, ...errors } } },
      async (req) => state(req.authDevice!.employeeId),
    );

    app.post(
      "/agent/leave",
      {
        schema: {
          tags: ["ajan"],
          summary: "İzin talebi açar (CRM'deki POST /leave-requests ile aynı kurallar)",
          security,
          body: LeaveRequestCreate,
          response: { 200: AgentLeaveResponse, 201: AgentLeaveResponse, ...errors },
        },
      },
      async (req, reply) => {
        const me = req.authDevice!.employeeId;
        const created = await submitLeave(db, me, req.body);
        return reply.code(created ? 201 : 200).send(await state(me));
      },
    );

    app.post(
      "/agent/leave/:id/cancel",
      {
        schema: {
          tags: ["ajan"],
          summary: "Bekleyen talebi geri çeker ya da başlamamış onaylı izni iptal eder",
          security,
          params: DecisionParams,
          body: LeaveCancelRequest,
          response: { 200: AgentLeaveResponse, ...errors },
        },
      },
      async (req) => {
        const me = req.authDevice!.employeeId;
        // Ajan üzerinden yalnızca kendi talebi (yönetici ya da İK yetkisi ajandan kullanılmaz).
        const [own] = await queryRows<{ id: string }>(db, sql`SELECT id FROM leave_requests WHERE id = ${req.params.id} AND employee_id = ${me}`);
        if (!own) throw new HttpError(404, "İzin talebi bulunamadı");
        await cancelLeave(db, { employeeId: me, hr: false }, req.params.id, req.body.gerekce);
        return state(me);
      },
    );
  };
