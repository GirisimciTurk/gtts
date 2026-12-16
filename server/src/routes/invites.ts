/** Invitations sent by a company (PERSONEL_EKLE): the person joins after signing in with EKYP and accepting. */
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { CompanyInvite, CompanyInvitesResponse, ErrorResponse, InviteCreate, InviteParams } from "@gtts/api";
import { audit } from "../audit.js";
import { covers, hasAny } from "../auth/permissions.js";
import { requireUser, type UserAuthOptions } from "../auth/user-token.js";
import { INVITE_DAYS } from "../company-setup.js";
import { queryRows, type Db } from "../db/client.js";
import { HttpError } from "../http-error.js";

const tags = ["yönetim"];
const security = [{ crmKullanici: [] }];
const errors = { 400: ErrorResponse, 401: ErrorResponse, 403: ErrorResponse, 404: ErrorResponse, 409: ErrorResponse, 503: ErrorResponse };
/** Open invitations of one company at a time. */
const MAX_OPEN = 200;

interface Row { id: string; eposta: string; birim_id: string; birim_adi: string; davet_eden: string | null; zaman: Date; bitis: Date }
const toInvite = (r: Row): z.infer<typeof CompanyInvite> => ({
  id: r.id, eposta: r.eposta, birim: { id: r.birim_id, ad: r.birim_adi }, davet_eden: r.davet_eden, zaman: r.zaman.toISOString(), bitis: r.bitis.toISOString(),
});

export const inviteRoutes = (db: Db, auth: UserAuthOptions | null): FastifyPluginAsyncZod =>
  async (app) => {
    app.addHook("preHandler", requireUser(db, auth));

    const open = (id: string | null = null) =>
      queryRows<Row>(db, sql`
        SELECT d.id, d.eposta, d.birim_id, u.ad AS birim_adi, e.ad_soyad AS davet_eden, d.zaman, d.bitis
        FROM company_invites d JOIN org_units u ON u.id = d.birim_id JOIN employees e ON e.id = d.davet_eden
        WHERE d.durum = 'BEKLIYOR' AND d.bitis > now() AND (${id}::uuid IS NULL OR d.id = ${id}::uuid) ORDER BY d.zaman DESC`);

    app.get(
      "/manage/invites",
      { schema: { tags, summary: "Bekleyen davetler", security, response: { 200: CompanyInvitesResponse, ...errors } } },
      async (req) => {
        const { yetki } = req.authUser!;
        if (!hasAny(yetki, "PERSONEL_EKLE")) throw new HttpError(403, "Davetleri görme yetkin yok");
        return { davetler: (await open()).filter((d) => covers(yetki, "PERSONEL_EKLE", d.birim_id)).map(toInvite) };
      },
    );

    app.post(
      "/manage/invites",
      {
        schema: {
          tags, security, summary: "Şirkete davet eder",
          description: `Kişi EKYP hesabıyla girip daveti kabul edince birime eklenir. Davet ${INVITE_DAYS} gün geçerlidir; aynı adrese yeniden davet süreyi ve birimi yeniler.`,
          body: InviteCreate, response: { 201: CompanyInvite, ...errors },
        },
      },
      async (req, reply) => {
        const u = req.authUser!;
        const eposta = req.body.eposta.toLowerCase();
        const [birim] = await queryRows<{ tur: string; kisisel: boolean }>(db, sql`
          SELECT u.tur, c.tur = 'KISISEL' AS kisisel FROM org_units u JOIN companies c ON c.id = u.sirket_id WHERE u.id = ${req.body.birim_id}`);
        if (!birim) throw new HttpError(404, "Birim bulunamadı");
        if (birim.kisisel) throw new HttpError(403, "Kişisel alana başkası davet edilemez; önce ekip ya da şirket kur");
        if (birim.tur === "SIRKET") throw new HttpError(400, "Çalışan doğrudan şirkete bağlanamaz; bir departman ya da ekip seçilmeli");
        if (!covers(u.yetki, "PERSONEL_EKLE", req.body.birim_id)) throw new HttpError(403, "Bu birime personel ekleme yetkin yok");
        const [kayitli] = await queryRows(db, sql`SELECT 1 FROM employees WHERE lower(eposta) = ${eposta}`);
        if (kayitli) throw new HttpError(409, "Bu e-posta şirkette zaten kayıtlı");
        const id = await db.transaction(async (tx) => {
          // An expired invitation to the same address is replaced, an open one is renewed.
          const { rows } = await tx.execute<{ id: string; acik: number }>(sql`
            INSERT INTO company_invites (id, eposta, birim_id, davet_eden, bitis)
            VALUES (${randomUUID()}, ${eposta}, ${req.body.birim_id}, ${u.employeeId}, now() + make_interval(days => ${INVITE_DAYS}))
            ON CONFLICT (sirket_id, eposta) WHERE durum = 'BEKLIYOR'
              DO UPDATE SET birim_id = EXCLUDED.birim_id, davet_eden = EXCLUDED.davet_eden, zaman = now(), bitis = EXCLUDED.bitis
            RETURNING id, (SELECT count(*)::int FROM company_invites WHERE durum = 'BEKLIYOR') AS acik`);
          if (rows[0]!.acik >= MAX_OPEN) throw new HttpError(409, "Çok fazla bekleyen davet var; önce eskileri iptal et");
          await audit(tx, u.employeeId, "DAVET_GONDER", `company_invite:${rows[0]!.id}`, { birim_id: req.body.birim_id });
          return rows[0]!.id;
        });
        return reply.code(201).send(toInvite((await open(id))[0]!));
      },
    );

    app.delete(
      "/manage/invites/:id",
      { schema: { tags, summary: "Bekleyen daveti iptal eder", security, params: InviteParams, response: { 204: z.null(), ...errors } } },
      async (req, reply) => {
        const u = req.authUser!;
        const [d] = await open(req.params.id);
        if (!d) throw new HttpError(404, "Davet bulunamadı");
        if (!covers(u.yetki, "PERSONEL_EKLE", d.birim_id)) throw new HttpError(403, "Bu birime personel ekleme yetkin yok");
        await db.execute(sql`UPDATE company_invites SET durum = 'IPTAL', karar_zamani = now() WHERE id = ${d.id} AND durum = 'BEKLIYOR'`);
        await audit(db, u.employeeId, "DAVET_IPTAL", `company_invite:${d.id}`, {});
        return reply.code(204).send(null);
      },
    );
  };
