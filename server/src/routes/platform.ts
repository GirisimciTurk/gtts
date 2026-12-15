/**
 * Service endpoints of the sign-in gateway (tools/dev-crm): which companies a verified EKYP email belongs to, creating
 * one, answering an invitation. The gateway is trusted to have verified the email; people cannot call these.
 */
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { CompanyCreate, ErrorResponse, InviteAnswer, InviteAnswerResponse, InviteParams, Membership, MembershipsResponse, PlatformPerson } from "@gtts/api";
import { requireService } from "../auth/service-token.js";
import type { UserAuthOptions } from "../auth/user-token.js";
import { answerInvite, createCompany, membershipsOf } from "../company-setup.js";
import type { Db } from "../db/client.js";

const security = [{ crmServis: [] }];
const tags = ["şirketler"];
const errors = { 400: ErrorResponse, 401: ErrorResponse, 404: ErrorResponse, 409: ErrorResponse, 503: ErrorResponse };

export const platformRoutes = (db: Db, auth: UserAuthOptions | null): FastifyPluginAsyncZod =>
  async (app) => {
    app.addHook("preHandler", requireService(auth));

    app.post(
      "/platform/memberships",
      { schema: { tags, summary: "E-postanın şirketleri ve bekleyen davetleri (servis hesabı)", security, body: PlatformPerson, response: { 200: MembershipsResponse, ...errors } } },
      async (req) => membershipsOf(db, req.body.eposta),
    );
    app.post(
      "/platform/companies",
      { schema: { tags, summary: "Şirket ya da kişisel alan kurar; kuran kişi genel müdürüdür (servis hesabı)", security, body: CompanyCreate, response: { 201: Membership, ...errors } } },
      async (req, reply) => reply.code(201).send(await createCompany(db, req.body)),
    );
    app.post(
      "/platform/invites/:id/answer",
      { schema: { tags, summary: "Daveti kabul eder ya da reddeder (servis hesabı)", security, params: InviteParams, body: InviteAnswer, response: { 200: InviteAnswerResponse, ...errors } } },
      async (req) => ({ uyelik: await answerInvite(db, req.params.id, req.body) }),
    );
  };
