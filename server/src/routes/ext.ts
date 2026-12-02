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
 */
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import {
  ApiClient, ApiClientList, ApiClientParams, CreateApiClient, CreatedApiClient, ErrorResponse, ExtReportParams, ExtReportQuery,
  ExtReportResponse, type ExtReportType,
} from "@gtts/api";
import { queryRows, type Db } from "../db/client.js";
import { requireUser, type UserAuthOptions } from "../auth/user-token.js";
import { newKeys, requireApiClient, type ApiClientAuth } from "../auth/api-client.js";
import { HttpError } from "../http-error.js";
import { audit } from "../audit.js";
import { dilBasligi } from "../i18n.js";
import { checkRange, companyWide, managedUnits, subtree, subtrees, timeBy, timeBySheet } from "../reports/time-by.js";
import { meetingLoad, meetingLoadSheet } from "../reports/meeting-load.js";
import { leaveReport, leaveSheet, workHours, workHoursSheet } from "../reports/attendance.js";
import { csv } from "./reports.js";
import type { Sayfa } from "../reports/xlsx.js";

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

/** İstemcinin görebileceği birimler; `birim` verilmişse (kapsamda olmalı) onun alt ağacı. */
export async function clientScope(db: Db, c: Pick<ApiClientAuth, "birimler">, birim: string | undefined): Promise<string[]> {
  const kapsam = await subtrees(db, c.birimler);
  if (!birim) return kapsam;
  if (!kapsam.includes(birim)) throw new HttpError(403, "Bu birim istemcinin birimleri arasında değil");
  return subtree(db, birim);
}

/** Bir dış rapor (çekme ve zamanlanmış gönderim ortak). */
export async function extReport(
  db: Db, c: Pick<ApiClientAuth, "birimler" | "kisiBazinda">, tur: ExtReportType, q: Pick<ExtReportQuery, "from" | "to" | "birim" | "boyut">,
): Promise<ExtReportResponse> {
  checkRange(q.from, q.to);
  const kapsam = await clientScope(db, c, q.birim);
  const kisi = c.kisiBazinda;
  switch (tur) {
    case "mesai":
      return { tur, kisi_bazinda: kisi, veri: await workHours(db, q.from, q.to, kapsam, kisi) };
    case "izin":
      return { tur, kisi_bazinda: kisi, veri: await leaveReport(db, q.from, q.to, kapsam, kisi) };
    case "zaman":
      return { tur, kisi_bazinda: kisi, veri: await timeBy(db, { boyut: q.boyut, from: q.from, to: q.to }, kapsam) };
    case "toplanti": {
      const veri = await meetingLoad(db, q.from, q.to, kapsam);
      return { tur, kisi_bazinda: kisi, veri: kisi ? veri : { ...veri, kisiler: [] } };
    }
  }
}

/** Raporun tablo biçimi (CSV). */
export function extSheet(r: ExtReportResponse, dil: "tr" | "en"): Sayfa {
  switch (r.tur) {
    case "mesai":
      return workHoursSheet(r.veri, dil);
    case "izin":
      return leaveSheet(r.veri, dil);
    case "zaman":
      return timeBySheet(r.veri, dil);
    case "toplanti":
      return meetingLoadSheet(r.veri, r.kisi_bazinda ? "kisi" : "ekip", dil);
  }
}

export const extRoutes = (db: Db): FastifyPluginAsyncZod =>
  async function (app) {
    app.addHook("preHandler", requireApiClient(db));

    app.get(
      "/ext/reports/:tur",
      {
        schema: {
          tags: ["dış sistemler"],
          summary: "Rapor çekme (API anahtarıyla): mesai, birimlere harcanan zaman, toplantı yükü, izin",
          security: [{ apiAnahtari: [] }],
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
