/**
 * EKYP toplantı webhook'u (POST /hooks/ekyp) ve ajanın EKYP toplantıları ekranı.
 * Şartname v2 → Toplantılar → EKYP'den otomatik aktarım; Eşleme kuralları.
 *
 * EKYP her değişiklikte toplantının son hâlini gönderir. İmza: HMAC-SHA256(paylaşılan anahtar,
 * `<X-EKYP-Timestamp>.<ham gövde>`), `X-EKYP-Signature: sha256=<hex>`; zaman damgası ±5 dakika.
 * Aynı olay (olay_id) bir kez işlenir; daha eski bir değişiklik (degisiklik_zamani) yenisinin üzerine
 * yazılmaz. Düzenleyen ve reddetmeyen katılımcılar şirket e-postasıyla aktif çalışanlara eşlenir ve
 * her biri için calendar_events'e kaynak = 'ekyp' satırı yazılır: hesaplamada TOPLANTI sayılır, o
 * sırada mola penceresi açılmaz. Başlık, açıklama ve ekler alınmaz. Değişen günler yeniden hesaplanır.
 *
 * Tekrarlayan toplantıda (seri_id) çalışanın verdiği proje ya da müşteri etiketi serinin sonraki
 * toplantılarına aktarılır: yeni gelen toplantı serideki son etiketi alır, etiketleme de sonraki
 * toplantıları günceller.
 */
import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { sql } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import {
  AgentEkypMeetingsQuery,
  AgentEkypMeetingsResponse,
  AgentMeetingLabel,
  AgentMeetingLabelParams,
  AgentMeetingLabelResponse,
  EkypAccountRequest,
  EkypAccountResponse,
  EkypHookRequest,
  EkypHookResponse,
  EkypTaskHookRequest,
  EkypTaskHookResponse,
  ErrorResponse,
} from "@gtts/api";
import { accountStatus, disconnectDevice, setAccountTracking } from "../company-setup.js";
import type { UpdateManifest } from "../agent/update-manifest.js";
import { queryRows, type Db } from "../db/client.js";
import { runInCompany } from "../db/company.js";
import { requireDevice, type AgentAuthOptions } from "../auth/agent-auth.js";
import { HttpError } from "../http-error.js";
import { enqueueDays } from "../compute/queue.js";
import { addDays, businessDayOf, zonedToUtc } from "../compute/tz.js";
import { applyTaskHook, linkedProjectOf, taskHookCompanies } from "../task-sync.js";

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/** İmzalı zaman damgasının kabul edilen sapması. */
export const EKYP_CLOCK_SKEW_SEC = 300;
/** Bir EKYP toplantısı en fazla bu kadar sürer. */
const MAX_SURE_MS = 24 * 3600_000;

export function ekypSignature(secret: string, timestamp: string, body: string): string {
  return "sha256=" + createHmac("sha256", secret).update(`${timestamp}.`).update(body).digest("hex");
}

function verify(secret: string, timestamp: string | undefined, signature: string | undefined, body: string, now: Date): void {
  if (!timestamp || !signature || !/^\d{1,12}$/.test(timestamp)) throw new HttpError(401, "İmza eksik");
  if (Math.abs(now.getTime() / 1000 - Number(timestamp)) > EKYP_CLOCK_SKEW_SEC) throw new HttpError(401, "İmzanın zamanı geçersiz");
  const beklenen = Buffer.from(ekypSignature(secret, timestamp, body));
  const gelen = Buffer.from(signature);
  if (gelen.length !== beklenen.length || !timingSafeEqual(gelen, beklenen)) throw new HttpError(401, "İmza geçersiz");
}

interface CalendarRow {
  id: string;
  employee_id: string;
  baslangic: Date;
  bitis: Date | null;
}

async function apply(tx: Tx, body: EkypHookRequest) {
  const t = body.toplanti;
  const baslangic = new Date(t.baslangic);
  const bitis = new Date(t.bitis);
  const seri = t.seri_id ?? null;

  const yeni = await tx.execute(sql`INSERT INTO ekyp_hook_events (olay_id) VALUES (${body.olay_id}) ON CONFLICT DO NOTHING`);
  if (!yeni.rowCount) return { durum: "YINELENEN" as const, eslesen: 0, eslesmeyen: 0, davetli: 0 };

  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`ekyp:${t.id}`}))`);
  // drizzle'ın execute'u zaman damgasını metin döndürür.
  const [onceki] = (await tx.execute(sql`SELECT degisiklik_zamani FROM ekyp_meetings WHERE harici_id = ${t.id}`)).rows as { degisiklik_zamani: string }[];
  if (onceki && new Date(onceki.degisiklik_zamani).getTime() > new Date(body.degisiklik_zamani).getTime()) {
    return { durum: "ESKI" as const, eslesen: 0, eslesmeyen: 0, davetli: 0 };
  }
  const iptal = body.tur === "IPTAL";
  await tx.execute(sql`
    INSERT INTO ekyp_meetings (harici_id, seri_id, baslangic, bitis, iptal, degisiklik_zamani)
    VALUES (${t.id}, ${seri}, ${baslangic.toISOString()}, ${bitis.toISOString()}, ${iptal}, ${body.degisiklik_zamani})
    ON CONFLICT (sirket_id, harici_id) DO UPDATE SET seri_id = EXCLUDED.seri_id, baslangic = EXCLUDED.baslangic, bitis = EXCLUDED.bitis,
      iptal = EXCLUDED.iptal, degisiklik_zamani = EXCLUDED.degisiklik_zamani, alinma = now()`);

  // Davetliler: düzenleyen ve reddetmeyen katılımcılar (adres küçük harfle tekilleştirilir).
  const yanitlar = new Map<string, string>();
  for (const k of t.katilimcilar) {
    const e = k.eposta.toLowerCase();
    if (k.yanit === "KATILMIYOR") yanitlar.delete(e);
    else yanitlar.set(e, k.yanit);
  }
  if (t.duzenleyen) yanitlar.set(t.duzenleyen.toLowerCase(), "DUZENLEYEN");
  const katilimciSayisi = t.katilimci_sayisi ?? yanitlar.size;

  const eslesen = (await tx.execute(sql`
    SELECT id, lower(eposta) AS eposta FROM employees
    WHERE aktif AND lower(eposta) = ANY(${sql.param([...yanitlar.keys()])}::text[])`)).rows as { id: string; eposta: string }[];
  const hedef = iptal ? new Map<string, string>() : new Map(eslesen.map((e) => [e.id, yanitlar.get(e.eposta)!]));

  const mevcut = ((await tx.execute(sql`
    SELECT id, employee_id, baslangic, bitis FROM calendar_events WHERE kaynak = 'ekyp' AND harici_id = ${t.id}`)).rows as { id: string; employee_id: string; baslangic: string; bitis: string | null }[])
    .map((r): CalendarRow => ({ ...r, baslangic: new Date(r.baslangic), bitis: r.bitis === null ? null : new Date(r.bitis) }));
  const aralik = (r: CalendarRow) => [r.baslangic, new Date((r.bitis ?? r.baslangic).getTime() - 1)];
  const yeniAralik = [baslangic, new Date(bitis.getTime() - 1)];

  const silinecek = mevcut.filter((r) => !hedef.has(r.employee_id));
  if (silinecek.length) {
    const ids = sql.param(silinecek.map((r) => r.id));
    // Kapanmış günün çizelgesi kayda bağlı olabilir; gün yeniden hesaplanınca yeniden yazılır.
    await tx.execute(sql`UPDATE time_entries SET calendar_event_id = NULL WHERE calendar_event_id = ANY(${ids}::uuid[])`);
    await tx.execute(sql`DELETE FROM meeting_invites WHERE calendar_event_id = ANY(${ids}::uuid[])`);
    await tx.execute(sql`DELETE FROM calendar_events WHERE id = ANY(${ids}::uuid[])`);
    for (const r of silinecek) await enqueueDays(tx, r.employee_id, aralik(r));
  }

  for (const [employeeId, yanit] of hedef) {
    const var_ = mevcut.find((r) => r.employee_id === employeeId);
    if (var_) {
      await tx.execute(sql`
        UPDATE calendar_events SET baslangic = ${baslangic.toISOString()}, bitis = ${bitis.toISOString()}, seri_id = ${seri},
          katilimci_sayisi = ${katilimciSayisi}, yanit = ${yanit}, cevrimici = ${t.cevrimici ?? null}
        WHERE id = ${var_.id}`);
      await enqueueDays(tx, employeeId, [...aralik(var_), ...yeniAralik]);
    } else {
      // Serideki son etiket yeni toplantıya aktarılır.
      await tx.execute(sql`
        INSERT INTO calendar_events (id, employee_id, harici_id, kaynak, baslangic, bitis, seri_id, katilimci_sayisi, yanit, cevrimici, proje_id, crm_musteri_id)
        SELECT ${randomUUID()}, ${employeeId}, ${t.id}, 'ekyp', ${baslangic.toISOString()}, ${bitis.toISOString()}, ${seri},
               ${katilimciSayisi}, ${yanit}, ${t.cevrimici ?? null}, e.proje_id, e.crm_musteri_id
        FROM (SELECT 1) AS bir
        LEFT JOIN LATERAL (
          SELECT proje_id, crm_musteri_id FROM calendar_events
          WHERE ${seri}::text IS NOT NULL AND employee_id = ${employeeId} AND seri_id = ${seri} AND baslangic < ${baslangic.toISOString()}
            AND (proje_id IS NOT NULL OR crm_musteri_id IS NOT NULL)
          ORDER BY baslangic DESC LIMIT 1
        ) e ON true`);
      await enqueueDays(tx, employeeId, yeniAralik);
    }
  }
  return { durum: "ISLENDI" as const, eslesen: hedef.size, eslesmeyen: iptal ? 0 : yanitlar.size - eslesen.length, davetli: iptal ? 0 : yanitlar.size };
}

/** `secret` yoksa uç 503 döner (EKYP_HOOK_SECRET_FILE tanımlı değil). */
export const ekypHookRoutes = (db: Db, secret: string | null, updates: UpdateManifest | null = null): FastifyPluginAsyncZod =>
  async (app) => {
    // İmza ham gövde üzerinden: JSON bu kapsamda metin olarak alınır, sonra ayrıştırılır.
    app.removeContentTypeParser("application/json");
    app.addContentTypeParser("application/json", { parseAs: "string", bodyLimit: 1024 * 1024 }, (req, body, done) => {
      (req as { rawBody?: string }).rawBody = body as string;
      try {
        done(null, JSON.parse(body as string));
      } catch {
        done(new HttpError(400, "Geçersiz JSON"), undefined);
      }
    });

    const signed = async (req: FastifyRequest) => {
      if (!secret) throw new HttpError(503, "EKYP webhook'u yapılandırılmadı");
      const h = req.headers;
      verify(secret, h["x-ekyp-timestamp"] as string | undefined, h["x-ekyp-signature"] as string | undefined, (req as { rawBody?: string }).rawBody ?? "", new Date());
    };

    app.post(
      "/hooks/ekyp",
      {
        // İmza, gövde şemasından önce: imzasız istek gövdesi hakkında bilgi almaz.
        preValidation: signed,
        schema: {
          tags: ["webhook"],
          summary: "EKYP toplantı değişiklikleri (oluşturma, değişiklik, iptal)",
          description:
            "Toplantının son hâli gönderilir. İmza: X-EKYP-Timestamp (Unix saniye) ve X-EKYP-Signature: sha256=<hex>, " +
            "HMAC-SHA256(paylaşılan anahtar, `<zaman>.<ham gövde>`); zaman ±5 dakika. Aynı olay_id bir kez işlenir; " +
            "daha eski degisiklik_zamani yok sayılır. Katılımcılar şirket e-postasıyla eşlenir; başlık ve açıklama alınmaz.",
          security: [{ ekypImza: [] }],
          body: EkypHookRequest,
          response: { 200: EkypHookResponse, 400: ErrorResponse, 401: ErrorResponse, 503: ErrorResponse },
        },
      },
      async (req) => {
        const t = req.body.toplanti;
        const sure = new Date(t.bitis).getTime() - new Date(t.baslangic).getTime();
        if (sure <= 0) throw new HttpError(400, "Bitiş başlangıçtan sonra olmalı");
        if (sure > MAX_SURE_MS) throw new HttpError(400, "Toplantı en fazla 24 saat sürebilir");
        // The participants may work in different companies: each one receives the meeting for its own people only.
        // A company that already has this meeting is told too (everybody from it may have left the meeting).
        const epostalar = [t.duzenleyen, ...t.katilimcilar.map((k) => k.eposta)].filter((e) => e != null).map((e) => e.toLowerCase());
        const sirketler = (await queryRows<{ sirket: string }>(db, sql`
          SELECT gtts_eposta_sirketleri(${sql.param([...new Set(epostalar)])}::text[]) AS sirket
          UNION SELECT gtts_toplanti_sirketleri(${t.id})`)).map((r) => r.sirket);
        const sonuclar = [];
        for (const s of sirketler) sonuclar.push(await runInCompany(s, () => db.transaction((tx) => apply(tx, req.body))));
        const islenen = sonuclar.filter((s) => s.durum === "ISLENDI");
        const eslesen = islenen.reduce((n, s) => n + s.eslesen, 0);
        const sonuc = {
          durum: islenen.length || !sonuclar.length ? ("ISLENDI" as const) : sonuclar[0]!.durum,
          eslesen,
          // People found nowhere. With one company this is its own count.
          eslesmeyen: islenen.length === 1 ? islenen[0]!.eslesmeyen : islenen.length ? Math.max(0, islenen[0]!.davetli - eslesen) : sonuclar.length || req.body.tur === "IPTAL" ? 0 : new Set(epostalar).size,
        };
        req.log.info({ ekyp: t.id, olay: req.body.olay_id, ...sonuc }, "EKYP toplantısı alındı");
        return sonuc;
      },
    );

    app.post(
      "/hooks/ekyp/gorev",
      {
        preValidation: signed,
        schema: {
          tags: ["webhook"],
          summary: "verimx7 task changes (through EKYP): one SyncHUB task per assignee",
          description:
            "The final state of a verimx7 task of a synced EKYP group project; signature as /hooks/ekyp. Each assignee that " +
            "is an active employee gets a copy in their company; a removed assignee's open copy is cancelled, SILINDI cancels " +
            "all open copies. The same olay_id is applied once; an older degisiklik_zamani is ignored. Writes from this " +
            "hook are not sent back to EKYP.",
          security: [{ ekypImza: [] }],
          body: EkypTaskHookRequest,
          response: { 200: EkypTaskHookResponse, 400: ErrorResponse, 401: ErrorResponse, 503: ErrorResponse },
        },
      },
      async (req) => {
        const now = new Date();
        const companies = await taskHookCompanies(db, req.body);
        let islenen = 0;
        const durumlar: string[] = [];
        for (const s of companies) {
          const r = await runInCompany(s, () => db.transaction((tx) => applyTaskHook(tx, req.body, now)));
          islenen += r.islenen;
          durumlar.push(r.durum);
        }
        req.log.info({ ekyp_gorev: req.body.gorev.harici_id, olay: req.body.olay_id, sirket: companies.length, durumlar, islenen }, "verimx7 task received");
        return { islenen };
      },
    );

    app.post(
      "/hooks/ekyp/account",
      {
        preValidation: signed,
        schema: {
          tags: ["webhook"],
          summary: "EKYP'deki durum kartı: kişinin şirketleri, bugünkü süresi, bilgisayarları ve davetleri",
          description: "EKYP, oturumdaki kişinin doğrulanmış e-postasını gönderir; imza /hooks/ekyp ile aynıdır. `cihaz_ayir` kişinin kendi bilgisayarının bağlantısını keser, `takip` takibi duraklatır ya da sürdürür.",
          security: [{ ekypImza: [] }],
          body: EkypAccountRequest,
          response: { 200: EkypAccountResponse, 400: ErrorResponse, 401: ErrorResponse, 404: ErrorResponse, 503: ErrorResponse },
        },
      },
      async (req) => {
        if (req.body.cihaz_ayir) await disconnectDevice(db, req.body.eposta, req.body.cihaz_ayir);
        if (req.body.takip) await setAccountTracking(db, req.body.eposta, req.body.takip.sirket_id, req.body.takip.acik);
        const windows = (await updates?.windows()) ?? null;
        return {
          ...(await accountStatus(db, req.body.eposta)),
          indirme: { windows: windows && { surum: windows.surum, yol: windows.yol }, linux: (await updates?.linux()) ?? false },
        };
      },
    );
  };

const errors = { 400: ErrorResponse, 401: ErrorResponse, 403: ErrorResponse, 404: ErrorResponse, 503: ErrorResponse };
const security = [{ cihazSertifikasi: [], ajanToken: [] }];

export const agentEkypRoutes = (db: Db, auth: AgentAuthOptions | null): FastifyPluginAsyncZod =>
  async (app) => {
    app.addHook("preHandler", requireDevice(db, auth));

    /** Çalışanın bugünkü ekiplerinin aktif projeleri: etiket olarak bunlar seçilir. */
    const teamProjects = async (me: string, bugun: string) =>
      queryRows<{ id: string; ad: string }>(db, sql`
        SELECT p.id, p.ad FROM projects p
        WHERE p.aktif AND (${linkedProjectOf(me)} OR EXISTS (
          SELECT 1 FROM unit_memberships m WHERE m.unit_id = p.unit_id AND m.employee_id = ${me}
            AND m.baslangic <= ${bugun}::date AND (m.bitis IS NULL OR m.bitis > ${bugun}::date)))
        ORDER BY p.ad`);
    const today = async (me: string) => {
      const [e] = await queryRows<{ saat_dilimi: string }>(db, sql`SELECT saat_dilimi FROM employees WHERE id = ${me}`);
      return { tz: e!.saat_dilimi, bugun: businessDayOf(new Date(), e!.saat_dilimi) };
    };

    app.get(
      "/agent/meetings/ekyp",
      {
        schema: {
          tags: ["ajan"],
          summary: "EKYP'den gelen toplantılarım ve etiketleri (varsayılan son 7 gün ve sonraki 30 gün)",
          security,
          querystring: AgentEkypMeetingsQuery,
          response: { 200: AgentEkypMeetingsResponse, ...errors },
        },
      },
      async (req) => {
        const me = req.authDevice!.employeeId;
        const { tz, bugun } = await today(me);
        const bas = req.query.baslangic ?? addDays(bugun, -7);
        const bit = req.query.bitis ?? addDays(bugun, 30);
        if (bit < bas) throw new HttpError(400, "Bitiş başlangıçtan önce olamaz");
        if (addDays(bas, 92) < bit) throw new HttpError(400, "En fazla 92 günlük aralık sorgulanır");
        const from = zonedToUtc(bas, "00:00", tz).toISOString();
        const to = zonedToUtc(addDays(bit, 1), "00:00", tz).toISOString();
        const rows = await queryRows<{
          id: string; baslangic: Date; bitis: Date; katilimci_sayisi: number | null; cevrimici: boolean | null;
          seri_id: string | null; proje_id: string | null; proje_ad: string | null; crm_musteri_id: string | null;
        }>(db, sql`
          SELECT c.id, c.baslangic, c.bitis, c.katilimci_sayisi, c.cevrimici, c.seri_id, c.proje_id, p.ad AS proje_ad, c.crm_musteri_id
          FROM calendar_events c LEFT JOIN projects p ON p.id = c.proje_id
          WHERE c.employee_id = ${me} AND c.kaynak = 'ekyp' AND c.baslangic < ${to} AND c.bitis > ${from}
          ORDER BY c.baslangic`);
        return {
          toplantilar: rows.map((r) => ({
            id: r.id,
            baslangic: r.baslangic.toISOString(),
            bitis: r.bitis.toISOString(),
            katilimci_sayisi: r.katilimci_sayisi,
            cevrimici: r.cevrimici,
            seri: r.seri_id !== null,
            proje: r.proje_id ? { id: r.proje_id, ad: r.proje_ad ?? "" } : null,
            crm_musteri_id: r.crm_musteri_id,
          })),
          projeler: await teamProjects(me, bugun),
        };
      },
    );

    app.put(
      "/agent/meetings/ekyp/:id/label",
      {
        schema: {
          tags: ["ajan"],
          summary: "EKYP toplantısına proje ya da müşteri etiketi (tekrarlayan toplantıda serinin sonrakilerine de)",
          description: "Proje, çalışanın bugünkü ekiplerinin aktif projelerinden seçilir; null etiketi kaldırır.",
          security,
          params: AgentMeetingLabelParams,
          body: AgentMeetingLabel,
          response: { 200: AgentMeetingLabelResponse, ...errors },
        },
      },
      async (req) => {
        const me = req.authDevice!.employeeId;
        const { proje_id, crm_musteri_id } = req.body;
        const [ev] = await queryRows<{ baslangic: Date; seri_id: string | null }>(db, sql`
          SELECT baslangic, seri_id FROM calendar_events WHERE id = ${req.params.id} AND employee_id = ${me} AND kaynak = 'ekyp'`);
        if (!ev) throw new HttpError(404, "Toplantı bulunamadı");
        if (proje_id) {
          const { bugun } = await today(me);
          if (!(await teamProjects(me, bugun)).some((p) => p.id === proje_id)) throw new HttpError(400, "Proje ekibinizin proje listesinde değil");
        }
        const seri = ev.seri_id
          ? sql`OR (seri_id = ${ev.seri_id} AND baslangic > ${ev.baslangic.toISOString()})`
          : sql``;
        const res = await db.execute(sql`
          UPDATE calendar_events SET proje_id = ${proje_id}, crm_musteri_id = ${crm_musteri_id}
          WHERE employee_id = ${me} AND kaynak = 'ekyp' AND (id = ${req.params.id} ${seri})`);
        return { guncellenen: res.rowCount ?? 0 };
      },
    );
  };
