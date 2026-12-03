/**
 * Kişi bazında imha tutanakları (İK). İmhayı uygulama sunucusu yapmaz (bkz. tools/person-destroy.ts);
 * burada yalnızca tutanaklar ve saklama süresi dolup imhayı bekleyen kişi sayısı okunur.
 */
import { sql } from "drizzle-orm";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { ErrorResponse, PersonDestructionsResponse } from "@gtts/api";
import { queryRows, type Db } from "../db/client.js";
import { requireUser, type UserAuthOptions } from "../auth/user-token.js";
import { HttpError } from "../http-error.js";
import { RETENTION_YEARS } from "../destruction/person.js";

const errors = { 401: ErrorResponse, 403: ErrorResponse, 503: ErrorResponse };

export const destructionRoutes = (db: Db, auth: UserAuthOptions | null): FastifyPluginAsyncZod =>
  async (app) => {
    app.addHook("preHandler", requireUser(db, auth));

    app.get(
      "/person-destructions",
      {
        schema: {
          tags: ["ekler"],
          summary: "Kişi bazında imha tutanakları (İK)",
          security: [{ crmKullanici: [] }],
          response: { 200: PersonDestructionsResponse, ...errors },
        },
      },
      async (req) => {
        if (!req.authUser!.roller.has("IK")) throw new HttpError(403, "İmha tutanaklarını yalnızca İK görür");
        const now = new Date().toISOString();
        const [rows, [b]] = await Promise.all([
          queryRows<{
            id: string; crm_personel_id: string; ayrilis: string; imha_zamani: Date; imha_hesabi: string;
            silinen: Record<string, number>; dosya_sayisi: number; silinen_surum: number;
          }>(db, sql`
            SELECT id, crm_personel_id, ayrilis::text AS ayrilis, imha_zamani, imha_hesabi, silinen, dosya_sayisi, silinen_surum
            FROM person_destructions ORDER BY imha_zamani DESC LIMIT 500`),
          queryRows<{ n: number }>(db, sql`
            SELECT count(*)::int AS n FROM employees
            WHERE ayrilis IS NOT NULL AND imha_zamani IS NULL
              AND (ayrilis + make_interval(years => ${RETENTION_YEARS}))::date <= (${now}::timestamptz AT TIME ZONE saat_dilimi)::date`),
        ]);
        return { imhalar: rows.map((r) => ({ ...r, imha_zamani: r.imha_zamani.toISOString() })), bekleyen: b?.n ?? 0 };
      },
    );
  };
