/**
 * Aylık puantaj kararları (CRM): çalışanların ay sonu onay ve itirazları (src/timesheet.ts). İK bütün
 * çalışanları, yönetici zinciri (vekalet dahil) ayın son gününde yönettiklerini görür (RLS). Karar vermemiş
 * kişi "onay bekliyor" diye listelenir.
 */
import { sql } from "drizzle-orm";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { ErrorResponse, TimesheetsQuery, TimesheetsResponse } from "@gtts/api";
import { queryRows, withViewer, type Db } from "../db/client.js";
import { requireUser, type UserAuthOptions } from "../auth/user-token.js";
import { HttpError } from "../http-error.js";
import { subtree } from "../reports/time-by.js";

const errors = { 400: ErrorResponse, 401: ErrorResponse, 403: ErrorResponse, 404: ErrorResponse, 503: ErrorResponse };
const security = [{ crmKullanici: [] }];

export const timesheetRoutes = (db: Db, auth: UserAuthOptions | null): FastifyPluginAsyncZod =>
  async (app) => {
    app.addHook("preHandler", requireUser(db, auth));

    app.get(
      "/timesheets",
      {
        schema: {
          tags: ["ekip"],
          summary: "Aylık puantaj kararları: çalışanların ay sonu onay ve itirazları",
          description:
            "İK herkesi, yönetici zinciri ayın son gününde yönettiklerini görür; kendisi listede yoktur. Karar vermemiş " +
            "kişinin kararı null'dır. Onaydan sonra değişen puantajı çalışan masaüstünde görür ve yeniden karar verir.",
          security,
          querystring: TimesheetsQuery,
          response: { 200: TimesheetsResponse, ...errors },
        },
      },
      async (req) => {
        const user = req.authUser!;
        const { ay, ekip } = req.query;
        const sonGun = sql`((${`${ay}-01`}::date + interval '1 month') - interval '1 day')::date`;
        let units: string[] | null = null;
        if (ekip) {
          const [unit] = await queryRows<{ id: string }>(db, sql`SELECT id FROM org_units WHERE crm_birim_id = ${ekip}`);
          if (!unit) throw new HttpError(404, "Ekip bulunamadı");
          units = await subtree(db, unit.id);
        }
        const rows = await withViewer(db, { employeeId: user.employeeId, ik: user.roller.has("IK") }, (v) =>
          queryRows<{
            employee_id: string; crm_personel_id: string; ad_soyad: string | null;
            karar: "ONAY" | "ITIRAZ" | null; zaman: Date | null; itiraz: string | null; ozet: string | null;
          }>(v, sql`
            SELECT e.id AS employee_id, e.crm_personel_id, e.ad_soyad, k.karar, k.zaman, k.itiraz, k.ozet
            FROM employees e
            LEFT JOIN LATERAL (
              SELECT karar, zaman, itiraz, ozet FROM timesheet_approvals t
              WHERE t.employee_id = e.id AND t.ay = ${ay} ORDER BY zaman DESC, id LIMIT 1
            ) k ON true
            WHERE e.id <> gtts_izleyen() AND e.imha_zamani IS NULL
              -- Türü ay içinde serbeste dönenin tam zamanlı günleri de onaya gelir.
              AND (e.calisma_turu = 'TAM_ZAMANLI' OR EXISTS (
                SELECT 1 FROM daily_summaries s WHERE s.employee_id = e.id AND s.is_gunu BETWEEN ${`${ay}-01`}::date AND ${sonGun}::date))
              AND (gtts_ik() OR gtts_yonetir(gtts_izleyen(), e.id, ${sonGun}))
              AND (e.ise_giris IS NULL OR e.ise_giris <= ${sonGun})
              AND (e.ayrilis IS NULL OR e.ayrilis >= ${`${ay}-01`}::date)
              AND (${units === null} OR EXISTS (
                SELECT 1 FROM unit_memberships m WHERE m.employee_id = e.id AND m.unit_id = ANY(${sql.param(units ?? [])}::uuid[])
                  AND m.baslangic <= ${sonGun} AND (m.bitis IS NULL OR m.bitis > ${sonGun})))
            ORDER BY k.karar NULLS FIRST, e.ad_soyad NULLS LAST, e.crm_personel_id`),
        );
        return {
          ay,
          kisiler: rows.map((r) => ({
            calisan: { employee_id: r.employee_id, crm_personel_id: r.crm_personel_id, ad_soyad: r.ad_soyad },
            karar: r.karar,
            zaman: r.zaman?.toISOString() ?? null,
            itiraz: r.itiraz,
            ozet: r.ozet,
          })),
        };
      },
    );
  };
