import { and, desc, eq, gt, inArray, lt, sql } from "drizzle-orm";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import {
  AGENT_EVENT_MAX_AGE_MS,
  AGENT_EVENT_MAX_AHEAD_MS,
  AgentEvent,
  type AgentCounter,
  AgentEventsRequest,
  AgentEventsResponse,
  ErrorResponse,
} from "@gtts/api";
import { queryRows, type Db } from "../db/client.js";
import { agentEventIds, agentEvents, offices } from "../db/schema.js";
import { meetingEnd } from "../compute/meetings.js";
import { enqueueDays } from "../compute/queue.js";
import { requireDevice, type AgentAuthOptions } from "../auth/agent-auth.js";
import { contains } from "../compute/intervals.js";
import { computeEmployeeDay, loadEmployee, lunchWindow, personalWindows } from "../compute/recompute.js";
import { LUNCH_MIN_MS } from "../compute/day.js";
import { windowPrompts } from "../agent/prompts.js";
import { rememberNetwork } from "../agent/current-network.js";
import { addDays, businessDayOf } from "../compute/tz.js";
import {
  classifiableIntervals,
  eventTime,
  hasClockSkew,
  isDelayed,
  matchesOfficeNetwork,
  overlapsAny,
  type Interval,
  type TimedEvent,
  trustedTime,
} from "../agent/ingest-logic.js";

export interface AgentEventsOptions {
  /** Kabul edilen en eski olayın yaşı (varsayılan 14 gün); geçmiş tarihli sabit veriyle çalışan testler büyütür. */
  maxAgeMs?: number;
}

type Atlanan = { event_uuid: string | null; neden: string };

/**
 * Kabul edilen olay. `cihaz_zamani` kaydedilecek zamandır: gerçek zaman (açılış sayacından) bildirilenden
 * 2 dakikadan fazla saparsa gerçek zaman, bildirilen zaman `bildirilen`de.
 */
export type ScreenedEvent = AgentEvent & { dogrulandi: boolean; guvenilir: Date | null; bildirilen: Date | null };

/**
 * Olayları tek tek doğrular: biçimi geçersiz ya da zamanı [now − maxAge, now + 10 dk] dışında olanlar
 * atlanır (neden ile), öbürleri döner. `gonderimSayac` verilirse olayların gerçek zamanı hesaplanır ve
 * aralık denetimi o zamanla yapılır.
 */
export function screenEvents(
  raw: readonly unknown[],
  now: Date,
  maxAgeMs: number,
  gonderimSayac?: AgentCounter,
): { gecerli: ScreenedEvent[]; atlanan: Atlanan[] } {
  const gecerli: ScreenedEvent[] = [];
  const atlanan: Atlanan[] = [];
  for (const r of raw) {
    const p = AgentEvent.safeParse(r);
    if (!p.success) {
      const u = (r as { event_uuid?: unknown } | null)?.event_uuid;
      const alanlar = [...new Set(p.error.issues.map((i) => String(i.path[0] ?? "olay")))].join(", ");
      atlanan.push({ event_uuid: typeof u === "string" ? u.slice(0, 100) : null, neden: `Geçersiz olay (${alanlar})` });
      continue;
    }
    const guvenilir = trustedTime(p.data.sayac, gonderimSayac, now);
    const { zaman, bildirilen } = eventTime(new Date(p.data.cihaz_zamani), guvenilir);
    const t = zaman.getTime();
    if (t < now.getTime() - maxAgeMs) atlanan.push({ event_uuid: p.data.event_uuid, neden: "Olay kabul süresinden (14 gün) eski" });
    else if (t > now.getTime() + AGENT_EVENT_MAX_AHEAD_MS) atlanan.push({ event_uuid: p.data.event_uuid, neden: "Olay zamanı 10 dakikadan fazla ileride" });
    else {
      gecerli.push({
        ...p.data,
        cihaz_zamani: bildirilen ? zaman.toISOString() : p.data.cihaz_zamani,
        dogrulandi: guvenilir !== null,
        guvenilir,
        bildirilen,
      });
    }
  }
  return { gecerli, atlanan };
}

/**
 * POST /api/v1/agent/events — ajanın olay toplu gönderimi.
 * Kimlik: cihaz sertifikası (vekil üzerinden mTLS) + ajan token'ı; gövdedeki `device_id`
 * sertifikadaki cihazla aynı olmalıdır. Olaylar tek tek doğrulanır; geçersiz ya da kabul aralığı
 * dışındaki olay atlanır (`atlanan`), gönderim yine 202 döner.
 */
export const agentEventsRoutes = (db: Db, auth: AgentAuthOptions | null, opts: AgentEventsOptions = {}): FastifyPluginAsyncZod =>
  async (app) => {
    const maxAgeMs = opts.maxAgeMs ?? AGENT_EVENT_MAX_AGE_MS;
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
        if (body.ag_gecidi_mac) {
          rememberNetwork(device.employeeId, body.ag_gecidi_mac, sunucuZamani);
          // Ofis listesinde olmayan ağ: öneri için gün başına bir satır (0036_ofis_agi.sql).
          if (device.officeId !== null && agEslesti !== true) {
            await db
              .execute(sql`
                INSERT INTO office_network_sightings (office_id, mac, employee_id, gun)
                VALUES (${device.officeId}, ${body.ag_gecidi_mac.toLowerCase()}::macaddr, ${device.employeeId}, ${sunucuZamani.toISOString()}::timestamptz::date)
                ON CONFLICT DO NOTHING`)
              .catch((err: unknown) => req.log.warn({ err }, "ofis ağı görülmesi yazılamadı"));
          }
        }

        const { gecerli, atlanan } = screenEvents(body.events, sunucuZamani, maxAgeMs, body.sayac);
        const duzeltilen = gecerli.filter((e) => e.bildirilen).length;
        if (duzeltilen > 0) {
          req.log.warn({ device_id: authDevice.id, duzeltilen }, "olay zamanı bilgisayar saatinden sapmış; gerçek zamanla kaydedildi");
        }
        if (atlanan.length > 0) {
          req.log.warn({ device_id: authDevice.id, atlanan: atlanan.length, ornek: atlanan.slice(0, 5) }, "ajan olayları atlandı");
        }
        const ek = atlanan.length > 0 ? { atlanan } : {};

        // Aynı gönderimde tekrarlanan event_uuid'leri bir kez say.
        let unique = [...new Map(gecerli.map((e) => [e.event_uuid, e])).values()];

        // Toplama penceresi dışındaki olaylar kaydedilmez (ajan zaten göndermemeli). 9 Aralık 2026'dan beri şirket
        // cihazında da: eski ajan şirket cihazında pencere bilmeden gönderir, kural burada uygulanır.
        let yokSayilan = 0;
        {
          const inWindow = await personalFilter(db, device.employeeId, unique.map((e) => new Date(e.cihaz_zamani)));
          const kept = unique.filter((_, i) => inWindow[i]);
          yokSayilan = unique.length - kept.length;
          unique = kept;
          if (yokSayilan > 0 && authDevice.sahiplik === "KISISEL") {
            req.log.warn({ device_id: authDevice.id, yok_sayilan: yokSayilan }, "kişisel cihazdan pencere dışı olay");
          }
        }
        if (unique.length === 0) {
          return reply.code(202).send({ kabul: 0, tekrar: gecerli.length - yokSayilan, saat_sapmasi: saatSapmasi, siniflandir: [], yok_sayilan: yokSayilan, pencereler: [], ...ek });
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
                  saatSapmasi: saatSapmasi || e.bildirilen !== null,
                  // Gerçek zaman biliniyorsa gecikme sunucu saatiyle ölçülür (bilgisayar saati yanlış olabilir).
                  gecikmeli: e.guvenilir ? isDelayed(e.guvenilir, sunucuZamani) : isDelayed(cihazZamani, gonderim),
                  zamanDogrulandi: e.dogrulandi,
                  bildirilenZaman: e.bildirilen,
                };
              }),
            );
            // Olayların düştüğü iş günleri yeniden hesaplanacak (gün kapanınca ya da geç gelen olayda).
            await enqueueDays(tx, device.employeeId, rows.map((e) => new Date(e.cihaz_zamani)));
          }
          return rows;
        });

        const siniflandir = await intervalsToClassify(db, body.device_id, device.employeeId, accepted);
        const pencereler = accepted.length > 0 ? await windowPrompts(db, device.employeeId, body.device_id, accepted) : [];

        return reply.code(202).send({
          kabul: accepted.length,
          tekrar: gecerli.length - accepted.length - yokSayilan,
          saat_sapmasi: saatSapmasi,
          siniflandir: siniflandir.map((i) => ({
            baslangic: i.baslangic.toISOString(),
            bitis: i.bitis.toISOString(),
          })),
          yok_sayilan: yokSayilan,
          pencereler,
          ...ek,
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

  // Bu gönderimden önce başlamış, kapanışı bu gönderimde gelen aralık. Çalışan koşulu (employee_id,
  // cihaz_zamani) indeksini kullandırır; yalnızca cihazla arama her gönderimde tüm olayları tarıyordu.
  const [previous] = await db
    .select({ tip: agentEvents.tip, zaman: agentEvents.cihazZamani })
    .from(agentEvents)
    .where(
      and(
        eq(agentEvents.employeeId, employeeId),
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
  const meetings = await queryRows<{ baslangic: Date; bitis: Date }>(
    db,
    sql`SELECT baslangic, ${meetingEnd} AS bitis FROM calendar_events
        WHERE employee_id = ${employeeId} AND baslangic < ${to.toISOString()} AND ${meetingEnd} > ${from.toISOString()}`,
  );
  const candidates = intervals.filter((i) => !overlapsAny(i, meetings));
  if (candidates.length === 0) return [];

  // Öğle arası kuralı: penceredeki ilk ve 30 dk'dan uzun boşluk sorulmadan MOLA sayılır.
  // Ajan dönüşten hemen sonra gönderdiği için dönüşteki aktiflik henüz kısadır; bu yüzden kural
  // aday aralığa doğrudan uygulanır: öğle penceresinde başlıyor, 30 dk'dan uzun ve günün o ana
  // kadarki hesabında daha önce öğle boşluğu yok. Günlük özet aynı boşluğu MOLA sayar.
  const emp = await loadEmployee(db, employeeId);
  if (!emp) return candidates;
  const result: Interval[] = [];
  for (const c of candidates) {
    const day = businessDayOf(c.baslangic, emp.saatDilimi);
    const lunch = lunchWindow(emp, day);
    if (lunch && contains(lunch, c.baslangic) && c.bitis.getTime() - c.baslangic.getTime() > LUNCH_MIN_MS) {
      const before = await computeEmployeeDay(db, emp, day, c.baslangic);
      if (!before.result.lunchGap) continue;
    }
    result.push(c);
  }
  return result;
}
