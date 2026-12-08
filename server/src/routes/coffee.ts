/**
 * Kahve Ruleti uç noktaları (SynergyHub 7. aşama; eşleştirme src/coffee.ts, günlük işte). Katılım gönüllüdür;
 * kişi kendi eşleşmelerini görür ve "görüştük" der. Grubun herkesi deyince her birine +10 Sinerji Kupası.
 */
import { sql } from "drizzle-orm";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import {
  CoffeeDoneResponse,
  CoffeeMatchParams,
  CoffeeOptin,
  CoffeeStatsResponse,
  ErrorResponse,
  KAHVE_EK_GUN,
  KAHVE_SAAT_DILIMI,
  KUPA_PUANI,
  MyCoffeeResponse,
  type CoffeeMatch,
} from "@gtts/api";
import { queryRows, type Db } from "../db/client.js";
import { requireUser, type UserAuthOptions } from "../auth/user-token.js";
import { HttpError } from "../http-error.js";
import { awardSystemKupa } from "./recognitions.js";

const errors = { 400: ErrorResponse, 401: ErrorResponse, 403: ErrorResponse, 404: ErrorResponse, 409: ErrorResponse, 503: ErrorResponse };
const security = [{ crmKullanici: [] }];
const GUN_MS = 86_400_000;

/** Eşleşme haftasının pazartesisinden "görüştük" denebilecek son an (İstanbul sürekli UTC+3). */
const sonZaman = (hafta: string) => new Date(Date.parse(`${hafta}T00:00:00+03:00`) + (7 + KAHVE_EK_GUN) * GUN_MS);

interface UyeRow {
  match_id: string;
  hafta: string;
  tamamlanma: string | null;
  employee_id: string;
  ad_soyad: string | null;
  sehir: string | null;
  saat_dilimi: string;
  gorustuk: string | null;
}

async function loadMatches(db: Db, me: string, where = sql`true`, limit = 8): Promise<CoffeeMatch[]> {
  const rows = await queryRows<UyeRow>(db, sql`
    WITH benim AS (
      SELECT m.id, m.hafta, m.tamamlanma FROM coffee_members b JOIN coffee_matches m ON m.id = b.match_id
      WHERE b.employee_id = ${me} AND ${where} ORDER BY m.hafta DESC LIMIT ${limit}
    )
    SELECT x.id AS match_id, x.hafta::text AS hafta, x.tamamlanma::text AS tamamlanma, u.employee_id, e.ad_soyad, e.sehir, e.saat_dilimi,
           u.gorustuk::text AS gorustuk
    FROM benim x JOIN coffee_members u ON u.match_id = x.id JOIN employees e ON e.id = u.employee_id
    ORDER BY x.hafta DESC, (u.employee_id = ${me}) DESC, e.ad_soyad, u.employee_id`);
  const gruplar = new Map<string, UyeRow[]>();
  for (const r of rows) gruplar.set(r.match_id, [...(gruplar.get(r.match_id) ?? []), r]);
  return [...gruplar.values()].map((g) => ({
    id: g[0]!.match_id,
    hafta: g[0]!.hafta,
    uyeler: g.map((u) => ({ employee_id: u.employee_id, ad_soyad: u.ad_soyad, sehir: u.sehir, saat_dilimi: u.saat_dilimi, gorustu: u.gorustuk !== null })),
    gorustum: g.some((u) => u.employee_id === me && u.gorustuk !== null),
    tamamlandi: g[0]!.tamamlanma !== null,
    son_zaman: sonZaman(g[0]!.hafta).toISOString(),
  }));
}

export const coffeeRoutes = (db: Db, auth: UserAuthOptions | null, saat: () => Date): FastifyPluginAsyncZod =>
  async (app) => {
    app.addHook("preHandler", requireUser(db, auth));

    async function me(employeeId: string) {
      const [r] = await queryRows<{ hafta: string; katiliyor: boolean; eslesti: boolean; sinerji: number }>(db, sql`
        WITH h AS (SELECT date_trunc('week', ${saat().toISOString()}::timestamptz AT TIME ZONE ${KAHVE_SAAT_DILIMI})::date AS hafta)
        SELECT h.hafta::text AS hafta,
               EXISTS (SELECT 1 FROM coffee_optins WHERE employee_id = ${employeeId}) AS katiliyor,
               EXISTS (SELECT 1 FROM coffee_rounds r WHERE r.hafta = h.hafta) AS eslesti,
               (SELECT coalesce(sum(puan), 0)::int FROM recognitions WHERE alan_id = ${employeeId} AND kupa = 'SINERJI' AND gizlenme IS NULL) AS sinerji
        FROM h`);
      return {
        katiliyor: r!.katiliyor,
        hafta: r!.hafta,
        bu_hafta_eslesti: r!.eslesti,
        eslesmeler: await loadMatches(db, employeeId),
        sinerji_puani: r!.sinerji,
      };
    }

    app.get(
      "/coffee/me",
      {
        schema: {
          tags: ["topluluk"],
          summary: "Kahve Ruleti: katılımın, bu haftanın ve son haftaların eşleşmeleri",
          security,
          response: { 200: MyCoffeeResponse, ...errors },
        },
      },
      async (req) => me(req.authUser!.employeeId),
    );

    app.put(
      "/coffee/optin",
      {
        schema: {
          tags: ["topluluk"],
          summary: "Kahve Ruleti'ne katıl ya da ayrıl (gönüllü)",
          description: "Eşleşme her pazartesi (İstanbul) yapılır; o haftanın eşleşmesinden sonra katılan sonraki hafta eşleşir. Ayrılmak var olan eşleşmeyi silmez.",
          security,
          body: CoffeeOptin,
          response: { 200: MyCoffeeResponse, ...errors },
        },
      },
      async (req) => {
        const id = req.authUser!.employeeId;
        await db.execute(
          req.body.katil
            ? sql`INSERT INTO coffee_optins (employee_id) VALUES (${id}) ON CONFLICT DO NOTHING`
            : sql`DELETE FROM coffee_optins WHERE employee_id = ${id}`,
        );
        return me(id);
      },
    );

    app.post(
      "/coffee/matches/:id/done",
      {
        schema: {
          tags: ["topluluk"],
          summary: "Kahve sohbetini yaptık",
          description:
            `Eşleşme haftası ve sonraki ${KAHVE_EK_GUN} gün içinde. Grubun etkin herkesi deyince görüştük diyen her birine ` +
            `+${KUPA_PUANI.SINERJI} Sinerji Kupası verilir (bir kez).`,
          security,
          params: CoffeeMatchParams,
          response: { 200: CoffeeDoneResponse, ...errors },
        },
      },
      async (req) => {
        const me = req.authUser!.employeeId;
        const id = req.params.id;
        const simdi = saat();
        const verilen = await db.transaction(async (tx) => {
          const [m] = (await tx.execute(sql`
            SELECT m.hafta::text AS hafta FROM coffee_matches m
            WHERE m.id = ${id} AND EXISTS (SELECT 1 FROM coffee_members u WHERE u.match_id = m.id AND u.employee_id = ${me})
            FOR UPDATE`)).rows as { hafta: string }[];
          if (!m) throw new HttpError(404, "Eşleşme bulunamadı");
          if (simdi >= sonZaman(m.hafta)) throw new HttpError(409, "Bu eşleşmenin süresi geçti; görüşme eşleşme haftası ve sonraki hafta içinde işaretlenir");
          await tx.execute(sql`
            UPDATE coffee_members SET gorustuk = ${simdi.toISOString()}::timestamptz
            WHERE match_id = ${id} AND employee_id = ${me} AND gorustuk IS NULL`);
          const uyeler = (await tx.execute(sql`
            SELECT u.employee_id, coalesce(e.ad_soyad, e.crm_personel_id) AS ad, u.gorustuk IS NOT NULL AS gorustu, e.aktif
            FROM coffee_members u JOIN employees e ON e.id = u.employee_id WHERE u.match_id = ${id}`)).rows as {
            employee_id: string;
            ad: string;
            gorustu: boolean;
            aktif: boolean;
          }[];
          const gorusen = uyeler.filter((u) => u.gorustu);
          if (gorusen.length < 2 || uyeler.some((u) => u.aktif && !u.gorustu)) return false;
          const tamam = await tx.execute(sql`
            UPDATE coffee_matches SET tamamlanma = ${simdi.toISOString()}::timestamptz WHERE id = ${id} AND tamamlanma IS NULL RETURNING 1`);
          if (!tamam.rows.length) return false;
          for (const u of gorusen) {
            const esler = gorusen.filter((x) => x.employee_id !== u.employee_id).map((x) => x.ad).join(", ");
            await awardSystemKupa(db, tx, { alan_id: u.employee_id, kupa: "SINERJI", mesaj: `Kahve Ruleti: ${esler} ile tanıştın`.slice(0, 500), kaynak: `kahve:${id}` });
          }
          return gorusen.some((u) => u.employee_id === me);
        });
        const [eslesme] = await loadMatches(db, me, sql`m.id = ${id}`, 1);
        return { eslesme: eslesme!, sinerji_puani: verilen ? KUPA_PUANI.SINERJI : null };
      },
    );

    app.get(
      "/coffee/stats",
      {
        schema: {
          tags: ["topluluk"],
          summary: "Kahve Ruleti katılımı (İK): katılan kişi ve son 8 haftanın eşleşmeleri",
          security,
          response: { 200: CoffeeStatsResponse, ...errors },
        },
      },
      async (req) => {
        if (!req.authUser!.roller.has("IK")) throw new HttpError(403, "Kahve Ruleti istatistiklerini yalnızca İK görür");
        const [k] = await queryRows<{ n: number }>(db, sql`
          SELECT count(*)::int AS n FROM coffee_optins o JOIN employees e ON e.id = o.employee_id WHERE e.aktif AND e.imha_zamani IS NULL`);
        const haftalar = await queryRows<{ hafta: string; katilimci: number; eslesme: number; tamamlanan: number }>(db, sql`
          SELECT r.hafta::text AS hafta, r.katilimci, count(m.id)::int AS eslesme, count(m.tamamlanma)::int AS tamamlanan
          FROM coffee_rounds r LEFT JOIN coffee_matches m ON m.hafta = r.hafta
          GROUP BY r.hafta, r.katilimci ORDER BY r.hafta DESC LIMIT 8`);
        return { katilimci: k!.n, haftalar };
      },
    );
  };
