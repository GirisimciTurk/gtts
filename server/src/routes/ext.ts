/**
 * Dış sistemler. Şartname v2 → API uç noktaları → Dış sistemler.
 *
 * - `GET/POST /api-clients`, `DELETE /api-clients/{id}`: API istemcileri; yalnızca genel müdür (kök
 *   birimi yöneten ya da vekili), CRM üzerinden. Anahtarlar yalnızca oluşturma yanıtında bir kez
 *   gösterilir. Tanım ve iptal denetim kaydına yazılır.
 * - `GET /ext/reports/{tur}?from=&to=&birim=&boyut=&format=`: API anahtarıyla rapor çekme (mesai,
 *   birimlere harcanan zaman, toplantı yükü, izin). İstemci yalnızca kendisine verilen birimlerin ve
 *   alt birimlerinin verisini, yalnızca izinli türleri alır; kişi bazında veri yalnızca izin verilmişse.
 *   Her çekim denetim kaydına (`DIS_RAPOR`, yapan: istemci) yazılır.
 * - `/ext/report-subscriptions` (listeleme, tanımlama, iptal) ve `/{id}/deliveries`: istemcinin kendi
 *   zamanlanmış gönderimleri ve gönderim geçmişi (gönderim: `jobs/report-delivery.ts`). İstemci başına
 *   en fazla 20 etkin abonelik.
 */
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import {
  ApiClient, ApiClientList, ApiClientParams, CreateApiClient, CreateReportSubscription, CreatedApiClient, ErrorResponse, ExtReportParams,
  ExtReportQuery, ExtReportResponse, ReportDeliveryList, ReportSubscription, ReportSubscriptionList, ReportSubscriptionParams,
  type ExtReportType,
} from "@gtts/api";
import { queryRows, type Db } from "../db/client.js";
import { requireUser, type UserAuthOptions } from "../auth/user-token.js";
import { newKeys, requireApiClient } from "../auth/api-client.js";
import { HttpError } from "../http-error.js";
import { audit } from "../audit.js";
import { dilBasligi } from "../i18n.js";
import { companyWide, managedUnits } from "../reports/time-by.js";
import { clientScope, extReport, extSheet } from "../reports/ext.js";
import { csv } from "../reports/csv.js";
import { periodEnd, periodStart, targetProblem, type Frequency } from "../jobs/report-delivery.js";
import { businessDayOf } from "../compute/tz.js";

export const MAX_SUBSCRIPTIONS = 20;

type SubscriptionRow = {
  id: string; rapor_turu: ExtReportType; siklik: Frequency; hedef_url: string; format: "json" | "csv"; birim: string | null;
  boyut: ReportSubscription["boyut"]; dil: "tr" | "en"; aktif: boolean; olusturma: Date; sonraki_bitis: string;
};
const SUB_COLUMNS = sql`id, rapor_turu, siklik, hedef_url, format, birim::text AS birim, boyut, dil, aktif, olusturma,
                        to_char(sonraki_bitis, 'YYYY-MM-DD') AS sonraki_bitis`;
const subscription = (r: SubscriptionRow): ReportSubscription => ({
  id: r.id, rapor_turu: r.rapor_turu, siklik: r.siklik, hedef_url: r.hedef_url, format: r.format, birim: r.birim, boyut: r.boyut, dil: r.dil,
  aktif: r.aktif, olusturma: new Date(r.olusturma).toISOString(), sonraki_donem: { from: periodStart(r.siklik, r.sonraki_bitis), to: r.sonraki_bitis },
});

const errors = { 400: ErrorResponse, 401: ErrorResponse, 403: ErrorResponse, 404: ErrorResponse, 409: ErrorResponse, 503: ErrorResponse };

type ClientRow = {
  id: string; ad: string; anahtar_onek: string; birimler: string[]; rapor_turleri: ExtReportType[]; kisi_bazinda: boolean; aktif: boolean;
  olusturma: Date; iptal_zamani: Date | null; son_kullanim: Date | null;
};
const COLUMNS = sql`id, ad, anahtar_onek, birimler::text[] AS birimler, rapor_turleri, kisi_bazinda, aktif, olusturma, iptal_zamani, son_kullanim`;
const iso = (d: Date | null) => (d ? new Date(d).toISOString() : null);

async function present(db: Db, rows: ClientRow[]): Promise<ApiClient[]> {
  const ids = [...new Set(rows.flatMap((r) => r.birimler))];
  const adlar = new Map(
    (await queryRows<{ id: string; ad: string }>(db, sql`SELECT id::text, ad FROM org_units WHERE id = ANY(ARRAY[${sql.join(ids.map((i) => sql`${i}::uuid`).concat(sql`NULL::uuid`), sql`, `)}])`))
      .map((u) => [u.id, u.ad]),
  );
  return rows.map((r) => ({
    id: r.id, ad: r.ad, anahtar_onek: r.anahtar_onek, birimler: r.birimler.map((id) => ({ id, ad: adlar.get(id) ?? null })),
    rapor_turleri: r.rapor_turleri, kisi_bazinda: r.kisi_bazinda, aktif: r.aktif,
    olusturma: iso(r.olusturma)!, iptal_zamani: iso(r.iptal_zamani), son_kullanim: iso(r.son_kullanim),
  }));
}

/** Genel müdür: kök birimi yöneten (vekaletler dahil). */
async function requireGeneralManager(db: Db, employeeId: string): Promise<void> {
  if (!(await companyWide(db, await managedUnits(db, employeeId)))) {
    throw new HttpError(403, "API istemcilerini yalnızca genel müdür tanımlar");
  }
}

export const apiClientRoutes = (db: Db, auth: UserAuthOptions | null): FastifyPluginAsyncZod =>
  async function (app) {
    app.addHook("preHandler", requireUser(db, auth));
    const security = [{ crmKullanici: [] }];

    app.get(
      "/api-clients",
      { schema: { tags: ["dış sistemler"], summary: "API istemcileri (yalnızca genel müdür)", security, response: { 200: ApiClientList, ...errors } } },
      async (req) => {
        await requireGeneralManager(db, req.authUser!.employeeId);
        const rows = await queryRows<ClientRow>(db, sql`SELECT ${COLUMNS} FROM api_clients ORDER BY aktif DESC, olusturma DESC`);
        return { istemciler: await present(db, rows) };
      },
    );

    app.post(
      "/api-clients",
      {
        schema: {
          tags: ["dış sistemler"],
          summary: "API istemcisi tanımla (yalnızca genel müdür); anahtarlar yalnızca bu yanıtta gösterilir",
          security,
          body: CreateApiClient,
          response: { 201: CreatedApiClient, ...errors },
        },
      },
      async (req, reply) => {
        const user = req.authUser!;
        await requireGeneralManager(db, user.employeeId);
        const b = req.body;
        const birimler = [...new Set(b.birimler)];
        const var_ = await queryRows<{ id: string }>(db, sql`SELECT id::text FROM org_units WHERE id = ANY(ARRAY[${sql.join(birimler.map((i) => sql`${i}::uuid`), sql`, `)}])`);
        const eksik = birimler.find((id) => !var_.some((u) => u.id === id));
        if (eksik) throw new HttpError(404, `Birim bulunamadı: ${eksik}`);
        const turler = [...new Set(b.rapor_turleri)];
        const k = newKeys();
        const id = randomUUID();
        const [row] = await queryRows<ClientRow>(
          db,
          sql`INSERT INTO api_clients (id, ad, anahtar_ozeti, anahtar_onek, imza_anahtari, birimler, rapor_turleri, kisi_bazinda, olusturan)
              SELECT ${id}, ${b.ad}, ${k.ozet}, ${k.onek}, ${k.imzaAnahtari},
                     ARRAY[${sql.join(birimler.map((i) => sql`${i}::uuid`), sql`, `)}],
                     ARRAY[${sql.join(turler.map((t) => sql`${t}`), sql`, `)}]::text[], ${b.kisi_bazinda}, ${user.employeeId}
              WHERE NOT EXISTS (SELECT 1 FROM api_clients WHERE lower(ad) = lower(${b.ad}) AND aktif)
              RETURNING ${COLUMNS}`,
        );
        if (!row) throw new HttpError(409, `Bu adla etkin bir istemci zaten var: ${b.ad}`);
        await audit(db, user.employeeId, "API_ISTEMCISI_TANIMI", id, { ad: b.ad, birimler, rapor_turleri: turler, kisi_bazinda: b.kisi_bazinda });
        const [c] = await present(db, [row]);
        return reply.code(201).send({ ...c!, api_anahtari: k.apiAnahtari, imza_anahtari: k.imzaAnahtari });
      },
    );

    app.delete(
      "/api-clients/:id",
      {
        schema: {
          tags: ["dış sistemler"],
          summary: "API istemcisini iptal et (yalnızca genel müdür); anahtar hemen geçersiz olur",
          security,
          params: ApiClientParams,
          response: { 200: ApiClient, ...errors },
        },
      },
      async (req) => {
        const user = req.authUser!;
        await requireGeneralManager(db, user.employeeId);
        const [row] = await queryRows<ClientRow>(
          db,
          sql`UPDATE api_clients SET aktif = false, iptal_zamani = COALESCE(iptal_zamani, now())
              WHERE id = ${req.params.id} RETURNING ${COLUMNS}`,
        );
        if (!row) throw new HttpError(404, "API istemcisi bulunamadı");
        await audit(db, user.employeeId, "API_ISTEMCISI_IPTALI", row.id, { ad: row.ad });
        return (await present(db, [row]))[0]!;
      },
    );
  };

export const extRoutes = (db: Db, opts: { allowPrivateTargets: boolean }): FastifyPluginAsyncZod =>
  async function (app) {
    app.addHook("preHandler", requireApiClient(db));
    const security = [{ apiAnahtari: [] }];

    app.get(
      "/ext/report-subscriptions",
      { schema: { tags: ["dış sistemler"], summary: "İstemcinin zamanlanmış gönderimleri", security, response: { 200: ReportSubscriptionList, ...errors } } },
      async (req) => {
        const rows = await queryRows<SubscriptionRow>(
          db,
          sql`SELECT ${SUB_COLUMNS} FROM report_subscriptions WHERE api_client_id = ${req.apiClient!.id} ORDER BY aktif DESC, olusturma DESC`,
        );
        return { abonelikler: rows.map(subscription) };
      },
    );

    app.post(
      "/ext/report-subscriptions",
      {
        schema: {
          tags: ["dış sistemler"],
          summary: "Zamanlanmış gönderim tanımla: rapor türü, sıklık, hedef adres, biçim; gövde HMAC ile imzalanır",
          security,
          body: CreateReportSubscription,
          response: { 201: ReportSubscription, ...errors },
        },
      },
      async (req, reply) => {
        const c = req.apiClient!;
        const b = req.body;
        if (!c.raporTurleri.has(b.rapor_turu)) throw new HttpError(403, "Bu istemci bu rapor türünü alamaz");
        const sorun = targetProblem(b.hedef_url, opts.allowPrivateTargets);
        if (sorun) throw new HttpError(400, sorun);
        if (b.birim) await clientScope(db, c, b.birim);
        if (b.boyut && b.rapor_turu !== "zaman") throw new HttpError(400, "Kırılım yalnızca birimlere harcanan zaman raporunda verilir");
        const [{ n }] = (await queryRows<{ n: number }>(
          db,
          sql`SELECT count(*)::int AS n FROM report_subscriptions WHERE api_client_id = ${c.id} AND aktif`,
        )) as [{ n: number }];
        if (n >= MAX_SUBSCRIPTIONS) throw new HttpError(409, `Bir istemcinin en fazla ${MAX_SUBSCRIPTIONS} etkin aboneliği olabilir`);
        // İlk gönderim içinde bulunulan dönemin kapanışından sonradır.
        const ilk = periodEnd(b.siklik, businessDayOf(new Date(), "UTC"));
        const id = randomUUID();
        const [row] = await queryRows<SubscriptionRow>(
          db,
          sql`INSERT INTO report_subscriptions (id, api_client_id, rapor_turu, siklik, hedef_url, format, birim, boyut, dil, sonraki_bitis)
              VALUES (${id}, ${c.id}, ${b.rapor_turu}, ${b.siklik}, ${b.hedef_url}, ${b.format}, ${b.birim ?? null}, ${b.rapor_turu === "zaman" ? (b.boyut ?? "musteri") : null},
                      ${b.dil}, ${ilk}::date)
              RETURNING ${SUB_COLUMNS}`,
        );
        await audit(db, c.id, "RAPOR_ABONELIGI", id, { istemci: c.ad, rapor_turu: b.rapor_turu, siklik: b.siklik, hedef_url: b.hedef_url });
        return reply.code(201).send(subscription(row!));
      },
    );

    app.delete(
      "/ext/report-subscriptions/:id",
      {
        schema: {
          tags: ["dış sistemler"],
          summary: "Zamanlanmış gönderimi durdur",
          security,
          params: ReportSubscriptionParams,
          response: { 200: ReportSubscription, ...errors },
        },
      },
      async (req) => {
        const c = req.apiClient!;
        const [row] = await queryRows<SubscriptionRow>(
          db,
          sql`UPDATE report_subscriptions SET aktif = false, iptal_zamani = COALESCE(iptal_zamani, now())
              WHERE id = ${req.params.id} AND api_client_id = ${c.id} RETURNING ${SUB_COLUMNS}`,
        );
        if (!row) throw new HttpError(404, "Abonelik bulunamadı");
        await audit(db, c.id, "RAPOR_ABONELIGI_IPTALI", row.id, { istemci: c.ad });
        return subscription(row);
      },
    );

    app.get(
      "/ext/report-subscriptions/:id/deliveries",
      {
        schema: {
          tags: ["dış sistemler"],
          summary: "Gönderim geçmişi ve hatalar (son 100 deneme)",
          security,
          params: ReportSubscriptionParams,
          response: { 200: ReportDeliveryList, ...errors },
        },
      },
      async (req) => {
        const [s] = await queryRows<{ id: string }>(
          db,
          sql`SELECT id FROM report_subscriptions WHERE id = ${req.params.id} AND api_client_id = ${req.apiClient!.id}`,
        );
        if (!s) throw new HttpError(404, "Abonelik bulunamadı");
        const rows = await queryRows<{
          id: string; from: string; to: string; deneme: number; zaman: Date; durum: "BASARILI" | "HATA"; http_kodu: number | null;
          hata: string | null; son_deneme: boolean; sure_ms: number; bayt: number;
        }>(
          db,
          sql`SELECT id, to_char(donem_baslangic, 'YYYY-MM-DD') AS "from", to_char(donem_bitis, 'YYYY-MM-DD') AS "to", deneme, zaman, durum,
                     http_kodu, hata, son_deneme, sure_ms, bayt
              FROM report_deliveries WHERE subscription_id = ${s.id} ORDER BY zaman DESC, deneme DESC LIMIT 100`,
        );
        return {
          gonderimler: rows.map(({ from, to, zaman, ...r }) => ({ ...r, donem: { from, to }, zaman: new Date(zaman).toISOString() })),
        };
      },
    );

    app.get(
      "/ext/reports/:tur",
      {
        schema: {
          tags: ["dış sistemler"],
          summary: "Rapor çekme (API anahtarıyla): mesai, birimlere harcanan zaman, toplantı yükü, izin",
          security,
          params: ExtReportParams,
          querystring: ExtReportQuery,
          response: { 200: ExtReportResponse, ...errors },
        },
      },
      async (req, reply) => {
        const c = req.apiClient!;
        const { tur } = req.params;
        if (!c.raporTurleri.has(tur)) throw new HttpError(403, "Bu istemci bu rapor türünü alamaz");
        const sonuc = await extReport(db, c, tur, req.query);
        await audit(db, c.id, "DIS_RAPOR", `${tur} ${req.query.from}/${req.query.to}`, {
          istemci: c.ad, birim: req.query.birim ?? null, boyut: tur === "zaman" ? req.query.boyut : null, format: req.query.format,
        });
        if (req.query.format === "json") return sonuc;
        const dil = dilBasligi(req.headers["accept-language"]);
        return reply
          .type("text/csv; charset=utf-8")
          .header("content-disposition", `attachment; filename="${tur}-${req.query.from}-${req.query.to}.csv"`)
          .serializer((p: unknown) => p as string)
          .send(csv(extSheet(sonuc, dil), dil === "en" ? "en-US" : "tr-TR") as unknown as ExtReportResponse);
      },
    );
  };
