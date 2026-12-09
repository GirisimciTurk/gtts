/**
 * GET /api/v1/exceptions — Günlük istisnalar. Şartname v2 → CRM ekranları → Günlük istisnalar
 * ("Yönetici; İK yalnızca geç gelme, erken çıkma ve yasal sınır uyarıları").
 *
 * Kişi listesi izleyen bağlamında seçilir (yönetici zinciri, vekalet dahil; İK herkes). Kurallar
 * src/compute/exceptions.ts'tedir; gün, kapanmamışsa o ana kadar hesaplanır. Yalnızca istisna türü ve
 * ilgili anlar döner, zaman çizelgesi dönmez.
 */
import { sql } from "drizzle-orm";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { ErrorResponse, ExceptionsQuery, ExceptionsResponse } from "@gtts/api";
import { queryRows, withViewer, type Db } from "../db/client.js";
import { requireUser, type UserAuthOptions } from "../auth/user-token.js";
import { HttpError } from "../http-error.js";
import { businessDayOf } from "../compute/tz.js";
import { HR_TYPES } from "../compute/exceptions.js";
import { employeesDayExceptions } from "../compute/day-exceptions.js";
import { loadEmployees } from "../compute/recompute.js";

interface Person {
  id: string;
  crm_personel_id: string;
  ad_soyad: string | null;
  yonetir: boolean;
}

export const exceptionRoutes = (db: Db, auth: UserAuthOptions | null): FastifyPluginAsyncZod =>
  async (app) => {
    app.addHook("preHandler", requireUser(db, auth));

    app.get(
      "/exceptions",
      {
        schema: {
          tags: ["ekip"],
          summary: "Günlük istisnalar",
          description:
            "Geç gelme (10 dk tolerans) ve erken çıkma (20 dk tolerans; yalnızca çalışma beklenen saatlerde), tahmini çıkış, 60 dk'yı aşan " +
            "açıklanmamış süre, plan yok, farklı ağ, ajan durdurma, günlük 11 saat ve yıllık fazla çalışma (220/270 saat, TR). " +
            "Yönetici zinciri bütün türleri, İK yalnızca geç gelme, erken çıkma ve yasal sınırları görür.",
          security: [{ crmKullanici: [] }],
          querystring: ExceptionsQuery,
          response: { 200: ExceptionsResponse, 400: ErrorResponse, 401: ErrorResponse, 403: ErrorResponse, 404: ErrorResponse, 503: ErrorResponse },
        },
      },
      async (req) => {
        const user = req.authUser!;
        const { tarih, ekip } = req.query;
        const now = new Date();
        if (tarih > businessDayOf(now, user.saatDilimi)) throw new HttpError(400, "Gelecekteki bir gün için istisna yok");

        let unitId: string | null = null;
        if (ekip) {
          const [u] = await queryRows<{ id: string }>(db, sql`SELECT id FROM org_units WHERE crm_birim_id = ${ekip}`);
          if (!u) throw new HttpError(404, "Ekip bulunamadı");
          unitId = u.id;
        }
        const viewer = { employeeId: user.employeeId, ik: user.roller.has("IK") };
        const people = await withViewer(db, viewer, (v) =>
          queryRows<Person>(
            v,
            sql`WITH RECURSIVE alt AS (
                  SELECT id FROM org_units WHERE id = ${unitId}
                  UNION SELECT o.id FROM org_units o JOIN alt a ON o.ust_birim_id = a.id
                )
                SELECT e.id, e.crm_personel_id, e.ad_soyad, gtts_yonetir(gtts_izleyen(), e.id, ${tarih}::date) AS yonetir
                FROM employees e
                WHERE e.aktif AND e.id <> gtts_izleyen() AND e.calisma_turu = 'TAM_ZAMANLI'
                  AND (gtts_ik() OR gtts_yonetir(gtts_izleyen(), e.id, ${tarih}::date))
                  AND (${unitId}::uuid IS NULL OR EXISTS (
                    SELECT 1 FROM unit_memberships m WHERE m.employee_id = e.id AND m.unit_id IN (SELECT id FROM alt)
                      AND m.baslangic <= ${tarih}::date AND (m.bitis IS NULL OR m.bitis > ${tarih}::date)))
                ORDER BY e.ad_soyad NULLS LAST, e.crm_personel_id`,
          ),
        );

        // Kişi başına ortak girdiler toplu okunur; günler aynı anda en fazla dört kişi için hesaplanır.
        const hesap = await employeesDayExceptions(db, await loadEmployees(db, people.map((p) => p.id)), tarih, now);
        const istisnalar = people.flatMap((p) =>
          (hesap.get(p.id) ?? [])
            .filter((e) => p.yonetir || HR_TYPES.has(e.tur))
            .map((e) => ({
              calisan: { employee_id: p.id, crm_personel_id: p.crm_personel_id, ad_soyad: p.ad_soyad },
              tur: e.tur,
              beklenen: e.beklenen?.toISOString() ?? null,
              gerceklesen: e.gerceklesen?.toISOString() ?? null,
              deger: e.deger,
              esik: e.esik,
            })),
        );
        return { tarih, istisnalar };
      },
    );
  };
