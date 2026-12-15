/**
 * Canlı durum: şu an kim aktif, uzakta, toplantıda, sahada, izinli ya da çevrimdışı.
 * Yalnızca durum ve geliş saati döner; süre bilgisi verilmez.
 */
import { sql } from "drizzle-orm";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { ErrorResponse, PresenceQuery, PresenceResponse, type AgentEventType, type PresenceState } from "@gtts/api";
import { queryRows, withViewer, type Db } from "../db/client.js";
import { requireUser, type AuthUser, type UserAuthOptions } from "../auth/user-token.js";
import { presenceVisibleEmployees } from "../auth/visibility.js";
import { BOUNDARY_REACH_MS, HEARTBEAT_GAP_MS, allRuns, effectiveWindow, workDay, type ActiveRun, type RawEvent } from "../compute/activity.js";
import { businessDayOf, businessDayWindow } from "../compute/tz.js";
import { meetingEnd } from "../compute/meetings.js";

/** Kilit ya da boşta kalma bundan uzun sürerse kişi "Uzakta" değil "Çevrimdışı" görünür. */
export const AWAY_MAX_MS = 2 * 60 * 60 * 1000;

interface Person {
  id: string;
  crm_personel_id: string;
  ad_soyad: string | null;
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
        return withViewer(db, { employeeId: user.employeeId, ik: user.roller.has("IK") }, (vdb) => live(vdb, db, user, req.query.ofis ?? null));
      },
    );
  };

/**
 * Görünür kişilerin canlı durumu; `db` izleyen bağlamındadır (RLS ham olayları da sınırlar).
 * İzin ve saha, türü ve notu gizleyen görünümlerden okunur (izin_gorunumu, saha_gorunumu).
 * Onaylı mesai düzeltmesinin gelişi hesaplanan gelişin yerine geçer (gün hesabıyla aynı, src/compute/day.ts).
 * Düzeltmeyi RLS İK'ya göstermez; burada yalnızca görünür kişilerin geliş saati okunduğu için `app` (uygulama
 * bağlamı) kullanılır.
 */
async function live(db: Db, app: Db, user: AuthUser, ofis: number | null) {
  const now = new Date();
  const ids = await presenceVisibleEmployees(db, user, businessDayOf(now, user.saatDilimi));

  const people = await queryRows<Person>(db, sql`
      SELECT id, crm_personel_id, ad_soyad, office_id, saat_dilimi FROM employees
      WHERE id = ANY(${sql.param(ids)}::uuid[]) AND (${ofis}::smallint IS NULL OR office_id = ${ofis}::smallint)
        AND calisma_turu = 'TAM_ZAMANLI' -- serbest uzman izlenmez (0047_calisma_turu.sql)
      ORDER BY crm_personel_id`);
  if (people.length === 0) return { zaman: now.toISOString(), kisiler: [] };

  const pids = sql.param(people.map((p) => p.id));
  const n = now.toISOString();
  // Okunan olaylar: bugünün iş günü penceresinin başından (geliş; sınırı aşan gece çalışmasını ayırmak için
  // BOUNDARY_REACH_MS öncesinden) ve son 2 saatten ("Uzakta") erken olanı, bir HEARTBEAT aralığı öncesinden.
  // Aralık, sınırdan önce açılmış ve süren oturumu bulmaya yeter: aktif aralıklar ardışık olaylar arasındaki
  // boşlukla kapanır, pencereye kırpılmış sonuç aynıdır. Sabit 30 saat geriye bakmak öğlen saatinde dünün
  // bütün olaylarını da okuyordu (satırların üçte ikisi).
  const from = new Date(
    Math.min(
      now.getTime() - AWAY_MAX_MS,
      ...people.map((p) => businessDayWindow(businessDayOf(now, p.saat_dilimi), p.saat_dilimi).baslangic.getTime() - BOUNDARY_REACH_MS),
    ) - HEARTBEAT_GAP_MS,
  );
  const gunOf = (p: Person) => businessDayOf(now, p.saat_dilimi);
  const [events, izinli, sahada, toplantida, duzeltmeler] = await Promise.all([
    queryRows<RawEvent & { employee_id: string; tip: AgentEventType }>(db, sql`
      SELECT employee_id, device_id AS "deviceId", tip, cihaz_zamani AS zaman, office_id AS "officeId"
      FROM agent_events
      WHERE employee_id = ANY(${pids}::uuid[])
        AND cihaz_zamani >= ${from.toISOString()} AND cihaz_zamani <= ${n}`),
    queryRows<{ employee_id: string }>(db, sql`
      SELECT DISTINCT employee_id FROM izin_gorunumu
      WHERE employee_id = ANY(${pids}::uuid[]) AND baslangic <= ${n} AND bitis > ${n} AND etkin`),
    queryRows<{ employee_id: string }>(db, sql`
      SELECT DISTINCT employee_id FROM saha_gorunumu
      WHERE employee_id = ANY(${pids}::uuid[]) AND (durum IS NULL OR durum = 'ONAYLANDI')
        AND aralik @> ${n}::timestamptz`),
    queryRows<{ employee_id: string }>(db, sql`
      SELECT DISTINCT employee_id FROM calendar_events
      WHERE employee_id = ANY(${pids}::uuid[]) AND baslangic <= ${n} AND ${meetingEnd} > ${n}`),
    // Bugünün onaylı mesai düzeltmesi: en son karar geçerlidir (computeEmployeeDay ile aynı).
    queryRows<{ employee_id: string; is_gunu: string; gelis: string | null }>(app, sql`
      SELECT DISTINCT ON (employee_id, is_gunu) employee_id, is_gunu::text AS is_gunu, yeni_deger->>'gelis' AS gelis
      FROM corrections
      WHERE employee_id = ANY(${pids}::uuid[]) AND is_gunu = ANY(${sql.param([...new Set(people.map(gunOf))])}::date[])
        AND tur = 'MESAI' AND durum = 'ONAYLANDI'
      ORDER BY employee_id, is_gunu, karar_zamani DESC`),
  ]);
  const duzeltilen = new Map(duzeltmeler.map((d) => [`${d.employee_id}|${d.is_gunu}`, d.gelis]));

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
      // Gece 05:00'i az aşan çalışma bugünün gelişi sayılmaz (bkz. dayBoundary).
      const day = workDay(runs, effectiveWindow(runs, businessDayWindow(gunOf(p), p.saat_dilimi)));
      const fix = duzeltilen.get(`${p.id}|${gunOf(p)}`);
      // Henüz gelmemiş bir saate düzeltilmişse (ileri saat) hesaplanan geliş kalır.
      const gelis = fix && new Date(fix) <= now ? new Date(fix) : (day?.gelis ?? null);
      return {
        employee_id: p.id,
        crm_personel_id: p.crm_personel_id,
        ad_soyad: p.ad_soyad,
        ofis_id: p.office_id,
        durum: presenceState(runs, now, {
          izinli: izin.has(p.id),
          sahada: saha.has(p.id),
          toplantida: toplanti.has(p.id),
        }),
        gelis: gelis?.toISOString() ?? null,
      };
    }),
  };
}
