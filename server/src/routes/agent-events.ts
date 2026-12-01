import { and, desc, eq, gt, inArray, lt, sql } from "drizzle-orm";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { AgentEventsRequest, AgentEventsResponse, ErrorResponse } from "@gtts/api";
import type { Db } from "../db/client.js";
import { agentEventIds, agentEvents, calendarEvents, offices } from "../db/schema.js";
import { requireDevice, type AgentAuthOptions } from "../auth/agent-auth.js";
import { contains } from "../compute/intervals.js";
import { loadEmployee, personalWindows } from "../compute/recompute.js";
import { addDays, businessDayOf } from "../compute/tz.js";
import {
  classifiableIntervals,
  hasClockSkew,
  isDelayed,
  matchesOfficeNetwork,
  overlapsAny,
  type TimedEvent,
} from "../agent/ingest-logic.js";

/**
 * POST /api/v1/agent/events — ajanın olay toplu gönderimi.
 * Kimlik: cihaz sertifikası (vekil üzerinden mTLS) + ajan token'ı; gövdedeki `device_id`
 * sertifikadaki cihazla aynı olmalıdır.
 */
export const agentEventsRoutes = (db: Db, auth: AgentAuthOptions | null): FastifyPluginAsyncZod =>
  async (app) => {
    app.post(
      "/agent/events",
      {
        preHandler: requireDevice(db, auth),
        schema: {
          tags: ["ajan"],
          summary: "Olay toplu gönderimi (en fazla 500 olay)",
          security: [{ cihazSertifikasi: [], ajanToken: [] }],
          body: AgentEventsRequest,
          response: { 202: AgentEventsResponse, 401: ErrorResponse, 403: ErrorResponse, 503: ErrorResponse },
        },
      },
      async (req, reply) => {
        const body = req.body;
        const sunucuZamani = new Date();
        const authDevice = req.authDevice!;
        if (body.device_id !== authDevice.id) {
          return reply.code(403).send({ hata: "device_id cihaz sertifikasıyla uyuşmuyor" });
        }

        const [office] = authDevice.officeId === null
          ? []
          : await db
              .select({ macs: offices.agGecidiMaclari })
              .from(offices)
              .where(eq(offices.id, authDevice.officeId));
        const device = { employeeId: authDevice.employeeId, officeId: authDevice.officeId, officeMacs: office?.macs ?? null };

        const gonderim = new Date(body.gonderim_zamani);
        const saatSapmasi = hasClockSkew(gonderim, sunucuZamani);
        const agEslesti = matchesOfficeNetwork(body.ag_gecidi_mac, device.officeMacs);

        // Aynı gönderimde tekrarlanan event_uuid'leri bir kez say.
        let unique = [...new Map(body.events.map((e) => [e.event_uuid, e])).values()];

        // Kişisel cihaz: toplama penceresi dışındaki olaylar kaydedilmez (ajan zaten göndermemeli).
        let yokSayilan = 0;
        if (authDevice.sahiplik === "KISISEL") {
          const inWindow = await personalFilter(db, device.employeeId, unique.map((e) => new Date(e.cihaz_zamani)));
          const kept = unique.filter((_, i) => inWindow[i]);
          yokSayilan = unique.length - kept.length;
          unique = kept;
          if (yokSayilan > 0) req.log.warn({ device_id: authDevice.id, yok_sayilan: yokSayilan }, "kişisel cihazdan pencere dışı olay");
        }
        if (unique.length === 0) {
          return reply.code(202).send({ kabul: 0, tekrar: body.events.length - yokSayilan, saat_sapmasi: saatSapmasi, siniflandir: [], yok_sayilan: yokSayilan });
        }

        const accepted = await db.transaction(async (tx) => {
          const inserted = await tx
            .insert(agentEventIds)
            .values(unique.map((e) => ({ deviceId: body.device_id, eventUuid: e.event_uuid })))
            .onConflictDoNothing()
            .returning({ eventUuid: agentEventIds.eventUuid });
          const fresh = new Set(inserted.map((r) => r.eventUuid));
          const rows = unique.filter((e) => fresh.has(e.event_uuid));
          if (rows.length > 0) {
            await tx.insert(agentEvents).values(
              rows.map((e) => {
                const cihazZamani = new Date(e.cihaz_zamani);
                return {
                  eventUuid: e.event_uuid,
                  employeeId: device.employeeId,
                  deviceId: body.device_id,
                  tip: e.tip,
                  cihazZamani,
                  sunucuZamani,
                  officeId: device.officeId,
                  agEslesti,
                  saatSapmasi,
                  gecikmeli: isDelayed(cihazZamani, gonderim),
                };
              }),
            );
            // Olayların düştüğü iş günleri yeniden hesaplanacak (gün kapanınca ya da geç gelen olayda).
            const zamanlar = rows.map((e) => new Date(e.cihaz_zamani).toISOString());
            await tx.execute(sql`
              INSERT INTO recompute_queue (employee_id, is_gunu)
              SELECT DISTINCT e.id, ((t AT TIME ZONE e.saat_dilimi) - interval '5 hours')::date
              FROM employees e, unnest(${sql.param(zamanlar)}::timestamptz[]) AS t
              WHERE e.id = ${device.employeeId}
              ON CONFLICT (employee_id, is_gunu) DO UPDATE SET eklenme = clock_timestamp()`);
          }
          return rows;
        });

        const siniflandir = await intervalsToClassify(db, body.device_id, device.employeeId, accepted);

        return reply.code(202).send({
          kabul: accepted.length,
          tekrar: body.events.length - accepted.length - yokSayilan,
          saat_sapmasi: saatSapmasi,
          siniflandir: siniflandir.map((i) => ({
            baslangic: i.baslangic.toISOString(),
            bitis: i.bitis.toISOString(),
          })),
          yok_sayilan: yokSayilan,
        });
      },
    );
  };

/** Her an için: kişisel cihazın toplama penceresi içinde mi. */
async function personalFilter(db: Db, employeeId: string, times: readonly Date[]): Promise<boolean[]> {
  const emp = await loadEmployee(db, employeeId);
  if (!emp || times.length === 0) return times.map(() => false);
  const days = times.map((t) => businessDayOf(t, emp.saatDilimi)).sort();
  // Gece yarısını geçen mesai için bir önceki günün penceresi de gerekir.
  const windows = await personalWindows(db, emp, addDays(days[0]!, -1), days[days.length - 1]!);
  return times.map((t) => windows.some((w) => contains(w, t)));
}

/** Yeni olaylardan mola penceresi gerektiren aralıkları bulur; toplantıyla çakışanları çıkarır. */
async function intervalsToClassify(
  db: Db,
  deviceId: string,
  employeeId: string,
  accepted: readonly { tip: TimedEvent["tip"]; cihaz_zamani: string }[],
) {
  if (accepted.length === 0) return [];
  const events: TimedEvent[] = accepted.map((e) => ({ tip: e.tip, zaman: new Date(e.cihaz_zamani) }));
  const earliest = new Date(Math.min(...events.map((e) => e.zaman.getTime())));

  // Bu gönderimden önce başlamış, kapanışı bu gönderimde gelen aralık.
  const [previous] = await db
    .select({ tip: agentEvents.tip, zaman: agentEvents.cihazZamani })
    .from(agentEvents)
    .where(
      and(
        eq(agentEvents.deviceId, deviceId),
        lt(agentEvents.cihazZamani, earliest),
        inArray(agentEvents.tip, ["IDLE_START", "LOCK", "IDLE_END", "UNLOCK"]),
        gt(agentEvents.cihazZamani, sql`${earliest}::timestamptz - interval '1 day'`),
      ),
    )
    .orderBy(desc(agentEvents.cihazZamani))
    .limit(1);
  const oncekiAcik =
    previous && (previous.tip === "IDLE_START" || previous.tip === "LOCK")
      ? { tip: previous.tip, zaman: previous.zaman }
      : null;

  const intervals = classifiableIntervals(events, oncekiAcik);
  if (intervals.length === 0) return [];

  const from = intervals[0]!.baslangic;
  const to = intervals[intervals.length - 1]!.bitis;
  const meetings = await db
    .select({ baslangic: calendarEvents.baslangic, bitis: calendarEvents.bitis })
    .from(calendarEvents)
    .where(
      and(
        eq(calendarEvents.employeeId, employeeId),
        lt(calendarEvents.baslangic, to),
        gt(calendarEvents.bitis, from),
      ),
    );
  return intervals.filter((i) => !overlapsAny(i, meetings));
}
