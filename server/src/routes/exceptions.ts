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
import { computeEmployeeDay, loadDayCalendar, loadEmployee } from "../compute/recompute.js";
import { subtract } from "../compute/intervals.js";
import { businessDayOf, zonedToUtc } from "../compute/tz.js";
import { dayExceptions, HR_TYPES, WEEKLY_LIMIT_SN } from "../compute/exceptions.js";
import { PLAN_DEADLINE_LOCAL } from "./agent-day.js";

interface Person {
  id: string;
  crm_personel_id: string;
  ad_soyad: string | null;
  yonetir: boolean;
}

/** Takvim yılında tarihe kadar haftalık 45 saati aşan net çalışmanın toplamı (sn). */
async function yearlyOvertime(db: Db, employeeId: string, tarih: string): Promise<number> {
  const [r] = await queryRows<{ sn: string | null }>(
    db,
    sql`SELECT sum(greatest(0, w - ${WEEKLY_LIMIT_SN})) AS sn FROM (
          SELECT date_trunc('week', is_gunu) AS hafta, sum(coalesce(net_calisma_sn, 0)) AS w
          FROM daily_summaries
          WHERE employee_id = ${employeeId} AND is_gunu >= date_trunc('year', ${tarih}::date) AND is_gunu <= ${tarih}::date
          GROUP BY 1) h`,
  );
  return Number(r?.sn ?? 0);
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
            "Geç gelme ve erken çıkma (10 dk tolerans, yalnızca çalışma beklenen saatlerde), tahmini çıkış, 60 dk'yı aşan " +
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
                WHERE e.aktif AND e.id <> gtts_izleyen()
                  AND (gtts_ik() OR gtts_yonetir(gtts_izleyen(), e.id, ${tarih}::date))
                  AND (${unitId}::uuid IS NULL OR EXISTS (
                    SELECT 1 FROM unit_memberships m WHERE m.employee_id = e.id AND m.unit_id IN (SELECT id FROM alt)
                      AND m.baslangic <= ${tarih}::date AND (m.bitis IS NULL OR m.bitis > ${tarih}::date)))
                ORDER BY e.ad_soyad NULLS LAST, e.crm_personel_id`,
          ),
        );

        const istisnalar = (
          await Promise.all(
            people.map(async (p) => {
              const emp = await loadEmployee(db, p.id);
              if (!emp) return [];
              const { result, window, closed } = await computeEmployeeDay(db, emp, tarih, now);
              const { calendar, fieldIntervals } = await loadDayCalendar(db, emp, tarih, window);
              const ws = window.baslangic.toISOString();
              const we = window.bitis.toISOString();
              const [[plan], [olay], yillik] = await Promise.all([
                queryRows<{ girildi: boolean }>(
                  db,
                  sql`SELECT plan_zamani IS NOT NULL AS girildi FROM daily_plans WHERE employee_id = ${p.id} AND is_gunu = ${tarih}::date`,
                ),
                queryRows<{ farkli_ag: number; durdurma: number }>(
                  db,
                  sql`SELECT count(*) FILTER (WHERE ag_eslesti = false)::int AS farkli_ag,
                             count(*) FILTER (WHERE tip = 'AGENT_STOP')::int AS durdurma
                      FROM agent_events WHERE employee_id = ${p.id} AND cihaz_zamani >= ${ws} AND cihaz_zamani < ${we}`,
                ),
                emp.ulke === "TR" ? yearlyOvertime(db, p.id, tarih) : Promise.resolve(null),
              ]);
              const t = result.totals;
              const list = dayExceptions({
                now,
                closed,
                expected: calendar.mesai ? subtract(calendar.mesai, calendar.calisilmayan) : [],
                gelis: t.gelis,
                cikis: t.cikis,
                tahminiCikis: t.tahminiCikis,
                devamEdiyor: t.devamEdiyor,
                aciklanmamisSn: t.aciklanmamisSn,
                netCalismaSn: t.netCalismaSn,
                gunlukSinirAsildi: t.gunlukSinirAsildi,
                planGirildi: plan?.girildi ?? false,
                planDeadline: zonedToUtc(tarih, PLAN_DEADLINE_LOCAL, emp.saatDilimi),
                sahaGunu: fieldIntervals.length > 0,
                farkliAgOlay: olay?.farkli_ag ?? 0,
                ajanDurdurma: olay?.durdurma ?? 0,
                yillikFazlaSn: yillik,
              });
              return list
                .filter((e) => p.yonetir || HR_TYPES.has(e.tur))
                .map((e) => ({
                  calisan: { employee_id: p.id, crm_personel_id: p.crm_personel_id, ad_soyad: p.ad_soyad },
                  tur: e.tur,
                  beklenen: e.beklenen?.toISOString() ?? null,
                  gerceklesen: e.gerceklesen?.toISOString() ?? null,
                  deger: e.deger,
                  esik: e.esik,
                }));
            }),
          )
        ).flat();
        return { tarih, istisnalar };
      },
    );
  };
