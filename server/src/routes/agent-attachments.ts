/**
 * Ajan (tepsi pencereleri) üzerinden ekler: akşam raporu, saha bildirimi, izin ve rapor belgesi.
 * Kurallar CRM uçlarıyla aynıdır (src/routes/attachments.ts → storeAttachment); ajan yalnızca
 * çalışanın kendi yüklediği ya da kendi kayıtlarına bağlı ekleri listeler.
 */
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { AgentAttachmentQuery, Attachment, AttachmentParams, AttachmentsResponse, ErrorResponse } from "@gtts/api";
import { queryRows, type Db } from "../db/client.js";
import { requireDevice, type AgentAuthOptions } from "../auth/agent-auth.js";
import { HttpError } from "../http-error.js";
import { audit } from "../audit.js";
import { loadEmployee } from "../compute/recompute.js";
import { MAX_BYTES } from "../attachments/codec.js";
import { columns, storeAttachment, toAttachment, WITHDRAW_MS, type AttachmentDeps, type Row } from "./attachments.js";
import { resolveDate } from "../day-plan.js";

const errors = {
  400: ErrorResponse, 401: ErrorResponse, 403: ErrorResponse, 404: ErrorResponse, 409: ErrorResponse,
  410: ErrorResponse, 413: ErrorResponse, 415: ErrorResponse, 422: ErrorResponse, 503: ErrorResponse,
};
const security = [{ cihazSertifikasi: [], ajanToken: [] }];

export const agentAttachmentRoutes = (db: Db, auth: AgentAuthOptions | null, deps: AttachmentDeps | null): FastifyPluginAsyncZod =>
  async (app) => {
    app.addHook("preHandler", requireDevice(db, auth));
    app.addHook("preHandler", async () => {
      // Çalışana yapılandırma ayrıntısı değil, ne yapacağı (panelde yöneticiye "Ek deposu yapılandırılmamış").
      if (!deps) throw new HttpError(503, "Dosya yükleme şu an kullanılamıyor; sistem yöneticisine haber ver");
    });

    /** Akşam raporu için gün kaydını bulur ya da açar; diğer türlerde verilen kimlik. */
    async function recordId(me: string, q: { kayit_turu: string; kayit_id?: string; tarih?: string }): Promise<string> {
      if (q.kayit_id) return q.kayit_id;
      const emp = await loadEmployee(db, me);
      if (!emp) throw new HttpError(404, "Çalışan bulunamadı");
      const tarih = resolveDate(emp, q.tarih!, new Date());
      await db.execute(sql`
        INSERT INTO daily_plans (id, employee_id, is_gunu) VALUES (${randomUUID()}, ${me}, ${tarih}::date)
        ON CONFLICT (employee_id, is_gunu) DO NOTHING`);
      const [p] = await queryRows<{ id: string }>(db, sql`SELECT id FROM daily_plans WHERE employee_id = ${me} AND is_gunu = ${tarih}::date`);
      return p!.id;
    }

    app.post(
      "/agent/attachments",
      {
        schema: {
          tags: ["ajan"],
          summary: "Dosya ekler (çok parçalı; CRM'deki POST /attachments ile aynı kurallar)",
          security,
          consumes: ["multipart/form-data"],
          querystring: AgentAttachmentQuery,
          response: { 201: Attachment, ...errors },
        },
      },
      async (req, reply) => {
        const d = req.authDevice!;
        if (!req.isMultipart()) throw new HttpError(400, "Dosya çok parçalı (multipart/form-data) gönderilmeli");
        const file = await req.file({ limits: { fileSize: MAX_BYTES, files: 1 } });
        if (!file) throw new HttpError(400, "Dosya bulunamadı (`dosya` alanı)");
        let data: Buffer;
        try {
          data = await file.toBuffer();
        } catch {
          throw new HttpError(413, "Dosya 25 MB'tan büyük olamaz");
        }
        const row = await storeAttachment(db, deps!, {
          userId: d.employeeId,
          tur: req.query.kayit_turu,
          kayitId: await recordId(d.employeeId, req.query),
          fileName: file.filename,
          data,
          kaynak: "AJAN",
          deviceId: d.id,
          cekimIstemci: req.query.cekim_zamani ? new Date(req.query.cekim_zamani) : null,
        });
        return reply.code(201).send(toAttachment(row, d.employeeId));
      },
    );

    app.get(
      "/agent/attachments",
      {
        schema: {
          tags: ["ajan"],
          summary: "Bir kaydın kendi eklerim (yüklediğim ya da kaydı bana ait olanlar)",
          security,
          querystring: AgentAttachmentQuery,
          response: { 200: AttachmentsResponse, ...errors },
        },
      },
      async (req) => {
        const me = req.authDevice!.employeeId;
        const kayit = await recordId(me, req.query);
        const rows = await queryRows<Row>(
          db,
          sql`SELECT ${columns} FROM attachments
              WHERE kayit_turu = ${req.query.kayit_turu} AND kayit_id = ${kayit} AND durum <> 'IMHA'
                AND (yukleyen = ${me} OR employee_id = ${me})
              ORDER BY yukleme_zamani`,
        );
        return { ekler: rows.map((r) => toAttachment(r, me)) };
      },
    );

    app.post(
      "/agent/attachments/:id/withdraw",
      {
        schema: {
          tags: ["ajan"],
          summary: "Yüklediğim eki 24 saat içinde geri çeker (dosya silinmez)",
          security,
          params: AttachmentParams,
          response: { 200: Attachment, ...errors },
        },
      },
      async (req) => {
        const me = req.authDevice!.employeeId;
        const [row] = await queryRows<Row>(db, sql`SELECT ${columns} FROM attachments WHERE id = ${req.params.id} AND yukleyen = ${me}`);
        if (!row) throw new HttpError(404, "Ek bulunamadı");
        if (row.durum !== "AKTIF") throw new HttpError(409, "Ek zaten geri çekilmiş ya da karantinada");
        if (Date.now() - row.yukleme_zamani.getTime() >= WITHDRAW_MS) throw new HttpError(409, "Geri çekme süresi (24 saat) doldu");
        await db.transaction(async (tx) => {
          await tx.execute(sql`UPDATE attachments SET durum = 'GERI_CEKILDI', geri_cekme_zamani = now() WHERE id = ${row.id} AND durum = 'AKTIF'`);
          await audit(tx, me, "EK_GERI_CEK", `attachment:${row.id}`, { kaynak: "AJAN" });
        });
        return toAttachment({ ...row, durum: "GERI_CEKILDI" }, me);
      },
    );
  };
