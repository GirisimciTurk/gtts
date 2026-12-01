import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { AgentRegisterRequest, AgentRegisterResponse, ErrorResponse } from "@gtts/api";
import type { Db } from "../db/client.js";
import { requireAgentUser, type AgentAuthOptions } from "../auth/agent-auth.js";
import { CsrError, issueDeviceCertificate } from "../auth/device-ca.js";

/**
 * POST /api/v1/agent/register — cihaz kaydı. Çalışan ajanda CRM'e cihaz akışıyla giriş yapar;
 * ajan aldığı token ve kendi ürettiği CSR ile bu uç noktayı çağırır. Cihaz çalışana ve
 * personel kartındaki ofisine bağlanır, sertifika imzalanıp döndürülür. Her kayıt yeni bir
 * cihaz satırı açar; eski cihazlar yönetim ekranından devre dışı bırakılır.
 */
export const agentRegisterRoutes = (db: Db, auth: AgentAuthOptions | null): FastifyPluginAsyncZod =>
  async (app) => {
    app.post(
      "/agent/register",
      {
        preHandler: requireAgentUser(db, auth),
        schema: {
          tags: ["ajan"],
          summary: "Cihaz kaydı: CSR'yi imzalar, cihaz sertifikası verir",
          description: "Bearer: CRM cihaz akışıyla alınmış ajan token'ı (azp = gtts-ajan). İstemci sertifikası gerekmez.",
          security: [{ ajanToken: [] }],
          body: AgentRegisterRequest,
          response: {
            201: AgentRegisterResponse,
            400: ErrorResponse,
            401: ErrorResponse,
            403: ErrorResponse,
            503: ErrorResponse,
          },
        },
      },
      async (req, reply) => {
        const user = req.agentUser!;
        const deviceId = randomUUID();
        let issued;
        try {
          issued = await issueDeviceCertificate(auth!.ca, req.body.csr, deviceId);
        } catch (err) {
          if (err instanceof CsrError) return reply.code(400).send({ hata: err.message });
          throw err;
        }

        await db.execute(sql`
          INSERT INTO devices (id, employee_id, platform, sahiplik, office_id, sertifika_parmakizi, sertifika_bitis, cihaz_adi)
          VALUES (${deviceId}, ${user.employeeId}, ${req.body.platform}, ${req.body.sahiplik}, ${user.officeId},
                  ${issued.fingerprint}, ${issued.notAfter.toISOString()}, ${req.body.cihaz_adi ?? null})`);
        req.log.info({ device_id: deviceId, employee_id: user.employeeId, sahiplik: req.body.sahiplik }, "cihaz kaydedildi");

        return reply.code(201).send({
          device_id: deviceId,
          sertifika: issued.certPem,
          ca_sertifikasi: auth!.ca.certPem,
          gecerlilik_bitis: issued.notAfter.toISOString(),
          ofis_id: user.officeId,
        });
      },
    );
  };
