/**
 * GET /api/v1/plans — Ekip kartları. Şartname v2 → CRM ekranları → Ekip kartları ("Dünkü plan,
 * gerçekleşen, bloke olanlar, notlar"; ekip üyeleri süreler olmadan, yönetici zinciri sürelerle).
 *
 * Bütün okumalar izleyen bağlamında yapılır: kartlar `plan_kartlari` görünümünden (süresiz), süreler
 * `time_entries` ve `daily_summaries` tablolarından gelir; RLS ekip arkadaşına süre satırı döndürmez,
 * bu yüzden kodda bir hata olsa bile süreler sızmaz. "Plan yok" durumu için gün takvimi (tatil, izin,
 * hafta tatili) uygulama rolüyle hesaplanır ve yalnızca dört değerli durum olarak döner.
 */
import { sql } from "drizzle-orm";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { ErrorResponse, PlansQuery, PlansResponse, type PlansResponse as Plans } from "@gtts/api";
import { queryRows, withViewer, type Db } from "../db/client.js";
import { requireUser, type UserAuthOptions } from "../auth/user-token.js";
import { HttpError } from "../http-error.js";
import { businessDayWindow, zonedToUtc } from "../compute/tz.js";
import { loadDayCalendar, loadEmployee } from "../compute/recompute.js";
import { PLAN_DEADLINE_LOCAL } from "../day-plan.js";

type Card = Plans["kartlar"][number];

interface CardRow {
  employee_id: string;
  plan_notu: string | null;
  yarin_notu: string | null;
  basarilar: string[] | null;
  plan_girildi: boolean;
  rapor_girildi: boolean;
  task_id: string | null;
  gorev_basligi: string | null;
  gorev_durumu: "ACIK" | "TAMAMLANDI" | "IPTAL" | null;
  planli: boolean | null;
  durum: "TAMAMLANDI" | "DEVAM" | "BLOKE" | null;
  bloke_nedeni: string | null;
}

/** Plan girilmediyse: çalışma beklenmiyorsa BEKLENMIYOR, 11:00 geçtiyse PLAN_YOK, değilse BEKLENIYOR. */
async function missingPlanStatus(db: Db, employeeId: string, tarih: string, now: Date): Promise<Card["plan_durumu"]> {
  const emp = await loadEmployee(db, employeeId);
  if (!emp) return "BEKLENMIYOR";
  const { calendar } = await loadDayCalendar(db, emp, tarih, businessDayWindow(tarih, emp.saatDilimi));
  if (calendar.beklenenMs === 0) return "BEKLENMIYOR";
  return now >= zonedToUtc(tarih, PLAN_DEADLINE_LOCAL, emp.saatDilimi) ? "PLAN_YOK" : "BEKLENIYOR";
}

export const planRoutes = (db: Db, auth: UserAuthOptions | null): FastifyPluginAsyncZod =>
  async (app) => {
    app.addHook("preHandler", requireUser(db, auth));

    app.get(
      "/plans",
      {
        schema: {
          tags: ["ekip"],
          summary: "Ekip kartları: plan, gerçekleşen, bloke olanlar, notlar",
          description:
            "Ekip üyeleri birbirinin kartını süreler olmadan, yönetici zinciri (vekalet dahil) sürelerle görür. " +
            "Kullanıcının görebildiği üyesi olmayan bir ekip istenirse 403 döner.",
          security: [{ crmKullanici: [] }],
          querystring: PlansQuery,
          response: { 200: PlansResponse, 401: ErrorResponse, 403: ErrorResponse, 404: ErrorResponse, 503: ErrorResponse },
        },
      },
      async (req) => {
        const user = req.authUser!;
        const { tarih, ekip } = req.query;
        const now = new Date();

        const [unit] = ekip
          ? await queryRows<{ id: string; ad: string; crm_birim_id: string | null }>(
              db,
              sql`SELECT id, ad, crm_birim_id FROM org_units WHERE crm_birim_id = ${ekip}`,
            )
          : await queryRows<{ id: string; ad: string; crm_birim_id: string | null }>(
              db,
              sql`SELECT u.id, u.ad, u.crm_birim_id FROM unit_memberships m JOIN org_units u ON u.id = m.unit_id
                  WHERE m.employee_id = ${user.employeeId} AND m.baslangic <= ${tarih}::date
                    AND (m.bitis IS NULL OR m.bitis > ${tarih}::date)`,
            );
        if (!unit) throw new HttpError(404, ekip ? "Ekip bulunamadı" : "Bu tarihte bir ekibe bağlı değilsin");

        const viewer = { employeeId: user.employeeId, ik: user.roller.has("IK") };
        const { people, rows, taskSecs, totals } = await withViewer(db, viewer, async (v) => {
          // Birim ve alt birimlerinin o tarihteki üyelerinden izleyenin kartını görebildikleri.
          const people = await queryRows<{ id: string; crm_personel_id: string; ad_soyad: string | null }>(
            v,
            sql`WITH RECURSIVE alt AS (
                  SELECT id FROM org_units WHERE id = ${unit.id}
                  UNION SELECT o.id FROM org_units o JOIN alt a ON o.ust_birim_id = a.id
                )
                SELECT DISTINCT e.id, e.crm_personel_id, e.ad_soyad
                FROM unit_memberships m JOIN employees e ON e.id = m.employee_id
                WHERE m.unit_id IN (SELECT id FROM alt) AND e.aktif AND e.calisma_turu = 'TAM_ZAMANLI'
                  AND m.baslangic <= ${tarih}::date AND (m.bitis IS NULL OR m.bitis > ${tarih}::date)
                  AND (e.id = gtts_izleyen() OR gtts_ekip_arkadasi(gtts_izleyen(), e.id, ${tarih}::date)
                       OR gtts_yonetir(gtts_izleyen(), e.id, ${tarih}::date))
                ORDER BY e.ad_soyad NULLS LAST, e.crm_personel_id`,
          );
          const ids = sql.param(people.map((p) => p.id));
          const [rows, taskSecs, totals] = await Promise.all([
            queryRows<CardRow>(v, sql`
              SELECT employee_id, plan_notu, yarin_notu, basarilar, plan_girildi, rapor_girildi, task_id, gorev_basligi,
                     gorev_durumu, planli, durum, bloke_nedeni
              FROM plan_kartlari WHERE is_gunu = ${tarih}::date AND employee_id = ANY(${ids}::uuid[])
              ORDER BY planli DESC NULLS LAST, gorev_basligi`),
            // RLS: yalnızca kendisi ve yönetici zinciri için satır döner.
            queryRows<{ employee_id: string; task_id: string; sn: number }>(v, sql`
              SELECT employee_id, task_id, sum(extract(epoch FROM bitis - baslangic))::int AS sn
              FROM time_entries
              WHERE is_gunu = ${tarih}::date AND employee_id = ANY(${ids}::uuid[])
                AND task_id IS NOT NULL AND kategori IN ('GOREV', 'SAHA')
              GROUP BY employee_id, task_id`),
            queryRows<{ employee_id: string; net_calisma_sn: number | null; gorev_orani: string | null; aciklanmamis_sn: number | null }>(v, sql`
              SELECT employee_id, net_calisma_sn, gorev_orani, aciklanmamis_sn FROM daily_summaries
              WHERE is_gunu = ${tarih}::date AND employee_id = ANY(${ids}::uuid[])`),
          ]);
          return { people, rows, taskSecs, totals };
        });
        if (people.length === 0) throw new HttpError(403, "Bu ekibin kartlarını görme yetkin yok");

        const secs = new Map(taskSecs.map((t) => [`${t.employee_id}/${t.task_id}`, t.sn]));
        const summary = new Map(totals.map((t) => [t.employee_id, t]));
        const kartlar = await Promise.all(
          people.map(async (p): Promise<Card> => {
            const own = rows.filter((r) => r.employee_id === p.id);
            const head = own[0];
            const s = summary.get(p.id);
            return {
              employee_id: p.id,
              crm_personel_id: p.crm_personel_id,
              ad_soyad: p.ad_soyad,
              plan_durumu: head?.plan_girildi ? "GIRILDI" : await missingPlanStatus(db, p.id, tarih, now),
              rapor_girildi: head?.rapor_girildi ?? false,
              plan_notu: head?.plan_notu ?? null,
              yarin_notu: head?.yarin_notu ?? null,
              basarilar: head?.basarilar ?? [],
              gorevler: own
                .filter((r) => r.task_id !== null)
                .map((r) => ({
                  task_id: r.task_id!,
                  baslik: r.gorev_basligi ?? "",
                  gorev_durumu: r.gorev_durumu ?? "ACIK",
                  planli: r.planli ?? false,
                  durum: r.durum,
                  bloke_nedeni: r.bloke_nedeni,
                  sure_sn: s ? (secs.get(`${p.id}/${r.task_id}`) ?? 0) : null,
                })),
              sureler: s
                ? { net_calisma_sn: s.net_calisma_sn, gorev_orani: s.gorev_orani === null ? null : Number(s.gorev_orani), aciklanmamis_sn: s.aciklanmamis_sn }
                : null,
            };
          }),
        );
        return { tarih, ekip: { crm_birim_id: unit.crm_birim_id, ad: unit.ad }, kartlar };
      },
    );
  };
