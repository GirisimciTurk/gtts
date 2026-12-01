/**
 * Canlı durum: şu an kim aktif, uzakta, toplantıda, sahada, izinli ya da çevrimdışı.
 * Yalnızca durum ve geliş saati döner; süre bilgisi verilmez.
 */
import { sql } from "drizzle-orm";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { ErrorResponse, PresenceQuery, PresenceResponse, type AgentEventType, type PresenceState } from "@gtts/api";
import { queryRows, type Db } from "../db/client.js";
import { requireUser, type UserAuthOptions } from "../auth/user-token.js";
import { presenceVisibleEmployees } from "../auth/visibility.js";
import { allRuns, workDay, type ActiveRun, type RawEvent } from "../compute/activity.js";
import { businessDayOf, businessDayWindow } from "../compute/tz.js";
import { meetingEnd } from "../compute/meetings.js";

/** Kilit ya da boşta kalma bundan uzun sürerse kişi "Uzakta" değil "Çevrimdışı" görünür. */
export const AWAY_MAX_MS = 2 * 60 * 60 * 1000;
/** Geliş için geriye bakılan süre: en geç günün başı (05:00) + açık kalan oturumlar. */
const LOOKBACK_MS = 30 * 60 * 60 * 1000;

interface Person {
  id: string;
  crm_personel_id: string;
  office_id: number | null;
  saat_dilimi: string;
}

export function presenceState(
  runs: readonly ActiveRun[],
  now: Date,
  flags: { izinli: boolean; sahada: boolean; toplantida: boolean },
): PresenceState {
  if (flags.izinli) return "IZINLI";
  if (flags.sahada) return "SAHADA";
  if (flags.toplantida) return "TOPLANTIDA";
  if (runs.some((r) => r.son === "DEVAM")) return "AKTIF";
  const last = runs.reduce<ActiveRun | undefined>((a, r) => (!a || r.bitis > a.bitis ? r : a), undefined);
  if (
    last?.son === "KAPANIS" &&
    (last.kapatan === "LOCK" || last.kapatan === "IDLE_START") &&
    now.getTime() - last.bitis.getTime() <= AWAY_MAX_MS
  ) {
    return "UZAKTA";
  }
  return "CEVRIMDISI";
}

export const presenceRoutes = (db: Db, auth: UserAuthOptions | null): FastifyPluginAsyncZod =>
  async (app) => {
    app.addHook("preHandler", requireUser(db, auth));

    app.get(
      "/presence/live",
      {
        schema: {
          tags: ["canlı durum"],
          security: [{ crmKullanici: [] }],
          summary: "Canlı durum (yalnızca durum ve geliş saati, süre yok)",
          description:
            "Kullanıcının görebildiği kişiler: kendisi, ekip arkadaşları, yöneticisi olduğu birimler (vekalet dahil), ofis müdürüyse ofisi, İK ise herkes.",
          querystring: PresenceQuery,
          response: { 200: PresenceResponse, 401: ErrorResponse, 403: ErrorResponse, 503: ErrorResponse },
        },
      },
      async (req) => {
        const user = req.authUser!;
        const now = new Date();
        const ids = await presenceVisibleEmployees(db, user, businessDayOf(now, user.saatDilimi));
        const ofis = req.query.ofis ?? null;

        const people = await queryRows<Person>(db, sql`
            SELECT id, crm_personel_id, office_id, saat_dilimi FROM employees
            WHERE id = ANY(${sql.param(ids)}::uuid[]) AND (${ofis}::smallint IS NULL OR office_id = ${ofis}::smallint)
            ORDER BY crm_personel_id`);
        if (people.length === 0) return { zaman: now.toISOString(), kisiler: [] };

        const pids = sql.param(people.map((p) => p.id));
        const n = now.toISOString();
        const [events, izinli, sahada, toplantida] = await Promise.all([
          queryRows<RawEvent & { employee_id: string; tip: AgentEventType }>(db, sql`
            SELECT employee_id, device_id AS "deviceId", tip, cihaz_zamani AS zaman, office_id AS "officeId"
            FROM agent_events
            WHERE employee_id = ANY(${pids}::uuid[])
              AND cihaz_zamani >= ${new Date(now.getTime() - LOOKBACK_MS).toISOString()} AND cihaz_zamani <= ${n}`),
          queryRows<{ employee_id: string }>(db, sql`
            SELECT DISTINCT r.employee_id FROM leave_requests r JOIN leave_types t ON t.id = r.leave_type_id
            WHERE r.employee_id = ANY(${pids}::uuid[]) AND r.baslangic <= ${n} AND r.bitis > ${n}
              AND (r.durum = 'ONAYLANDI' OR (r.durum = 'BEKLIYOR' AND t.ozel_nitelikli))`),
          queryRows<{ employee_id: string }>(db, sql`
            SELECT DISTINCT employee_id FROM field_days
            WHERE employee_id = ANY(${pids}::uuid[]) AND durum = 'ONAYLANDI'
              AND coalesce(gerceklesen, planlanan) @> ${n}::timestamptz`),
          queryRows<{ employee_id: string }>(db, sql`
            SELECT DISTINCT employee_id FROM calendar_events
            WHERE employee_id = ANY(${pids}::uuid[]) AND baslangic <= ${n} AND ${meetingEnd} > ${n}`),
        ]);

        const set = (r: { employee_id: string }[]) => new Set(r.map((x) => x.employee_id));
        const izin = set(izinli);
        const saha = set(sahada);
        const toplanti = set(toplantida);
        const byEmployee = new Map<string, RawEvent[]>();
        for (const e of events) {
          const list = byEmployee.get(e.employee_id) ?? [];
          list.push(e);
          byEmployee.set(e.employee_id, list);
        }

        return {
          zaman: n,
          kisiler: people.map((p) => {
            const runs = allRuns(byEmployee.get(p.id) ?? [], now);
            const day = workDay(runs, businessDayWindow(businessDayOf(now, p.saat_dilimi), p.saat_dilimi));
            return {
              employee_id: p.id,
              crm_personel_id: p.crm_personel_id,
              ofis_id: p.office_id,
              durum: presenceState(runs, now, {
                izinli: izin.has(p.id),
                sahada: saha.has(p.id),
                toplantida: toplanti.has(p.id),
              }),
              gelis: day?.gelis.toISOString() ?? null,
            };
          }),
        };
      },
    );
  };
