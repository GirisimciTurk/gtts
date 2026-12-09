/**
 * Dış pazarlamacı uç noktaları (kullanıcı kararı, 9 Aralık 2026; migrations/0056_pazarlama.sql).
 *
 * - Yönetim (PAZARLAMA yetkisi, şirket geneli): satılan işler kataloğu (`/marketing/offerings`) ve pazarlamacıların
 *   satabileceği işlere eşlenmesi (`/marketing/marketers`). Oran değişikliği yalnızca sonraki satışları etkiler.
 * - Pazarlamacının kendi alanı (`/marketing/me/...`): eşlendiği işler, oranları ve tanıtımları.
 *
 * Pazarlamacının oturumu yalnızca bu alana, Hakedişim'e, Hesabım'a ve bildirimlere açılır; şirket içi yetkisi
 * yoktur (src/auth/user-token.ts).
 */
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import {
  ErrorResponse,
  Marketer,
  MarketerOfferingsUpdate,
  MarketerParams,
  MarketersResponse,
  MyOfferingsResponse,
  SalesOffering,
  SalesOfferingCreate,
  SalesOfferingParams,
  SalesOfferingsResponse,
  SalesOfferingUpdate,
} from "@gtts/api";
import { queryRows, type Db, type Exec } from "../db/client.js";
import { requireUser, type AuthUser, type UserAuthOptions } from "../auth/user-token.js";
import { covers } from "../auth/permissions.js";
import { HttpError } from "../http-error.js";
import { audit } from "../audit.js";
import { loadPreferences } from "../preferences.js";

const errors = { 400: ErrorResponse, 401: ErrorResponse, 403: ErrorResponse, 404: ErrorResponse, 409: ErrorResponse, 503: ErrorResponse };
const security = [{ crmKullanici: [] }];
const tags = ["pazarlama"];

const YALNIZ_PAZARLAMA = "Pazarlamayı yalnızca PAZARLAMA yetkisi olan yönetir";
const YALNIZ_PAZARLAMACI = "Bu alan pazarlamacılar içindir";
const AYNI_AD = "Katalogda bu adla bir iş var";
const IS_YOK = "İş bulunamadı";
const PAZARLAMACI_YOK = "Pazarlamacı bulunamadı";

export const yonetir = (u: AuthUser) => covers(u.yetki, "PAZARLAMA", null);
function requireYonetim(u: AuthUser): void {
  if (!yonetir(u)) throw new HttpError(403, YALNIZ_PAZARLAMA);
}
export function requirePazarlamaci(u: AuthUser): void {
  if (!u.pazarlamaci) throw new HttpError(403, YALNIZ_PAZARLAMACI);
}

const isUnique = (e: unknown) => (e as { code?: string; cause?: { code?: string } }).code === "23505" || (e as { cause?: { code?: string } }).cause?.code === "23505";

interface OfferingRow {
  id: string;
  ad: string;
  aciklama: string;
  komisyon_orani: number;
  birim_id: string | null;
  birim_ad: string | null;
  aktif: boolean;
  guncelleme: Date;
  pazarlamacilar: { employee_id: string; ad_soyad: string | null; sehir: string | null }[];
}

const offeringSelect = sql`
  SELECT o.id, o.ad, o.aciklama, o.komisyon_orani::float8 AS komisyon_orani, o.birim_id, u.ad AS birim_ad, o.aktif, o.guncelleme,
         coalesce((SELECT json_agg(json_build_object('employee_id', e.id, 'ad_soyad', e.ad_soyad, 'sehir', e.sehir)
                                   ORDER BY e.ad_soyad, e.crm_personel_id)
                   FROM marketer_offerings m JOIN employees e ON e.id = m.employee_id
                   WHERE m.offering_id = o.id AND e.aktif), '[]'::json) AS pazarlamacilar
  FROM sales_offerings o LEFT JOIN org_units u ON u.id = o.birim_id`;

const toOffering = (r: OfferingRow): SalesOffering => ({
  id: r.id,
  ad: r.ad,
  aciklama: r.aciklama,
  komisyon_orani: r.komisyon_orani,
  birim: r.birim_id ? { id: r.birim_id, ad: r.birim_ad } : null,
  aktif: r.aktif,
  pazarlamacilar: r.pazarlamacilar,
  guncelleme: r.guncelleme.toISOString(),
});

async function loadOffering(db: Db, id: string): Promise<OfferingRow | null> {
  const [r] = await queryRows<OfferingRow>(db, sql`${offeringSelect} WHERE o.id = ${id}`);
  return r ?? null;
}

async function birimVar(db: Db, id: string | null): Promise<void> {
  if (id === null) return;
  const [u] = await queryRows<{ id: string }>(db, sql`SELECT id FROM org_units WHERE id = ${id}`);
  if (!u) throw new HttpError(404, "Birim bulunamadı");
}

interface MarketerRow {
  id: string;
  crm_personel_id: string;
  ad_soyad: string | null;
  sehir: string | null;
  eposta: string | null;
  isler: { id: string; ad: string; aktif: boolean }[];
}

const marketerSelect = sql`
  SELECT e.id, e.crm_personel_id, e.ad_soyad, e.sehir, e.eposta,
         coalesce((SELECT json_agg(json_build_object('id', o.id, 'ad', o.ad, 'aktif', o.aktif) ORDER BY o.ad)
                   FROM marketer_offerings m JOIN sales_offerings o ON o.id = m.offering_id
                   WHERE m.employee_id = e.id), '[]'::json) AS isler
  FROM employees e
  WHERE e.calisma_turu = 'PAZARLAMACI' AND e.aktif AND e.imha_zamani IS NULL`;

const toMarketer = (r: MarketerRow): Marketer => ({
  calisan: { employee_id: r.id, ad_soyad: r.ad_soyad, sehir: r.sehir },
  crm_personel_id: r.crm_personel_id,
  eposta: r.eposta,
  isler: r.isler,
});

/** Pazarlamacıya yeni eşlendiği işler bildirilir (dilinde). */
async function notifyMatched(w: Exec, kisi: string, isler: { id: string; ad: string; oran: number }[], now: Date): Promise<void> {
  if (!isler.length) return;
  const en = ((await loadPreferences(w, [kisi])).get(kisi)?.dil ?? "tr") === "en";
  const liste = isler.map((i) => (en ? `${i.ad} (${i.oran.toLocaleString("en-US")}%)` : `${i.ad} (%${i.oran.toLocaleString("tr-TR")})`)).join(", ");
  const baslik = en ? "New jobs you can sell" : "Satabileceğin yeni işler";
  const govde = en
    ? `You can now sell: ${liste}. Your commission is the given share of each collection.`
    : `Artık şu işleri satabilirsin: ${liste}. Komisyonun her tahsilatın yanında yazan yüzdesidir.`;
  await w.execute(sql`
    INSERT INTO notifications (alici_id, tur, anahtar, baslik, govde, baglanti)
    VALUES (${kisi}, 'PAZARLAMA', ${`pazarlama-eslesme:${kisi}:${now.toISOString()}`}, ${baslik}, ${govde.slice(0, 1000)},
            ${JSON.stringify({ ekran: "satis-islerim" })}::jsonb)
    ON CONFLICT (alici_id, anahtar) DO NOTHING`);
}

export const marketingRoutes = (db: Db, auth: UserAuthOptions | null): FastifyPluginAsyncZod =>
  async (app) => {
    app.addHook("preHandler", requireUser(db, auth));

    // ───── Katalog ─────
    app.get(
      "/marketing/offerings",
      {
        schema: {
          tags,
          summary: "Satılan işler kataloğu (PAZARLAMA)",
          description: "Pasif işler dahil; her işte eşlenmiş etkin pazarlamacılar.",
          security,
          response: { 200: SalesOfferingsResponse, ...errors },
        },
      },
      async (req) => {
        requireYonetim(req.authUser!);
        const rows = await queryRows<OfferingRow>(db, sql`${offeringSelect} ORDER BY o.aktif DESC, lower(o.ad)`);
        // Türkçe alfabe sırası (veritabanı harmanlaması Ş'yi Z'den sonraya koyar).
        const birimler = (await queryRows<{ id: string; ad: string }>(db, sql`SELECT id, ad FROM org_units`)).sort((a, b) => a.ad.localeCompare(b.ad, "tr"));
        return { isler: rows.map(toOffering), birimler };
      },
    );

    app.post(
      "/marketing/offerings",
      {
        schema: {
          tags,
          summary: "Kataloğa iş ekle (PAZARLAMA)",
          description: "Ad katalogda tektir (büyük/küçük harf ayırmadan). Komisyon oranı tahsilatın yüzdesidir.",
          security,
          body: SalesOfferingCreate,
          response: { 201: SalesOffering, ...errors },
        },
      },
      async (req, reply) => {
        const u = req.authUser!;
        requireYonetim(u);
        const b = req.body;
        await birimVar(db, b.birim_id);
        const id = randomUUID();
        await db
          .transaction(async (tx) => {
            await tx.execute(sql`
              INSERT INTO sales_offerings (id, ad, aciklama, komisyon_orani, birim_id, olusturan_id)
              VALUES (${id}, ${b.ad}, ${b.aciklama}, ${b.komisyon_orani}, ${b.birim_id}, ${u.employeeId})`);
            await audit(tx, u.employeeId, "PAZARLAMA_IS", `sales_offering:${id}`, { yeni: b });
          })
          .catch((e: unknown) => {
            throw isUnique(e) ? new HttpError(409, AYNI_AD) : e;
          });
        return reply.code(201).send(toOffering((await loadOffering(db, id))!));
      },
    );

    app.patch(
      "/marketing/offerings/:id",
      {
        schema: {
          tags,
          summary: "Katalogdaki işi değiştir ya da pasifleştir (PAZARLAMA)",
          description:
            "Oran değişikliği yalnızca sonraki satışları etkiler: onaylanmış satış oranı kendine kilitler. Pasif işe yeni " +
            "satış bildirilemez ve yeni eşleşme yapılamaz; mevcut eşleşmeler kalır.",
          security,
          params: SalesOfferingParams,
          body: SalesOfferingUpdate,
          response: { 200: SalesOffering, ...errors },
        },
      },
      async (req) => {
        const u = req.authUser!;
        requireYonetim(u);
        const b = req.body;
        const eski = await loadOffering(db, req.params.id);
        if (!eski) throw new HttpError(404, IS_YOK);
        if (b.birim_id !== undefined) await birimVar(db, b.birim_id);
        const set = [sql`guncelleme = now()`];
        if (b.ad !== undefined) set.push(sql`ad = ${b.ad}`);
        if (b.aciklama !== undefined) set.push(sql`aciklama = ${b.aciklama}`);
        if (b.komisyon_orani !== undefined) set.push(sql`komisyon_orani = ${b.komisyon_orani}`);
        if (b.birim_id !== undefined) set.push(sql`birim_id = ${b.birim_id}`);
        if (b.aktif !== undefined) set.push(sql`aktif = ${b.aktif}`);
        await db
          .transaction(async (tx) => {
            await tx.execute(sql`UPDATE sales_offerings SET ${sql.join(set, sql`, `)} WHERE id = ${eski.id}`);
            const onceki = Object.fromEntries(
              Object.keys(b).map((k) => [k, k === "birim_id" ? eski.birim_id : (eski as unknown as Record<string, unknown>)[k] ?? null]),
            );
            await audit(tx, u.employeeId, "PAZARLAMA_IS", `sales_offering:${eski.id}`, { yeni: b, onceki });
          })
          .catch((e: unknown) => {
            throw isUnique(e) ? new HttpError(409, AYNI_AD) : e;
          });
        return toOffering((await loadOffering(db, eski.id))!);
      },
    );

    // ───── Pazarlamacılar ─────
    app.get(
      "/marketing/marketers",
      {
        schema: {
          tags,
          summary: "Etkin pazarlamacılar ve satabilecekleri işler (PAZARLAMA)",
          security,
          response: { 200: MarketersResponse, ...errors },
        },
      },
      async (req) => {
        requireYonetim(req.authUser!);
        const rows = await queryRows<MarketerRow>(db, sql`${marketerSelect} ORDER BY e.ad_soyad, e.crm_personel_id`);
        return { pazarlamacilar: rows.map(toMarketer) };
      },
    );

    app.put(
      "/marketing/marketers/:employee_id/offerings",
      {
        schema: {
          tags,
          summary: "Pazarlamacının satabileceği işleri belirle (PAZARLAMA)",
          description:
            "Listedeki işler pazarlamacının satabileceği işlerin tamamıdır; listede olmayan eşleşme kaldırılır. Yeni eşleşme " +
            "yalnızca etkin işe yapılır. Yeni eşlenen işler pazarlamacıya bildirilir.",
          security,
          params: MarketerParams,
          body: MarketerOfferingsUpdate,
          response: { 200: Marketer, ...errors },
        },
      },
      async (req) => {
        const u = req.authUser!;
        requireYonetim(u);
        const kisi = req.params.employee_id;
        const [m] = await queryRows<MarketerRow>(db, sql`${marketerSelect} AND e.id = ${kisi}`);
        if (!m) throw new HttpError(404, PAZARLAMACI_YOK);
        const istenen = [...new Set(req.body.is_idleri)];
        const isler = await queryRows<{ id: string; ad: string; aktif: boolean; oran: number }>(
          db,
          sql`SELECT id, ad, aktif, komisyon_orani::float8 AS oran FROM sales_offerings WHERE id = ANY(${sql.param(istenen)}::uuid[])`,
        );
        if (isler.length !== istenen.length) throw new HttpError(404, IS_YOK);
        const mevcut = new Set(m.isler.map((i) => i.id));
        const eklenen = isler.filter((i) => !mevcut.has(i.id));
        if (eklenen.some((i) => !i.aktif)) throw new HttpError(409, "Pasif bir iş pazarlamacıya eşlenmez");
        const kalan = new Set(istenen);
        const silinen = [...mevcut].filter((id) => !kalan.has(id));
        if (eklenen.length || silinen.length) {
          const now = new Date();
          await db.transaction(async (tx) => {
            await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`pazarlamaci-eslesme:${kisi}`}))`);
            if (silinen.length) {
              await tx.execute(sql`DELETE FROM marketer_offerings WHERE employee_id = ${kisi} AND offering_id = ANY(${sql.param(silinen)}::uuid[])`);
            }
            for (const i of eklenen) {
              await tx.execute(sql`
                INSERT INTO marketer_offerings (employee_id, offering_id, atayan_id) VALUES (${kisi}, ${i.id}, ${u.employeeId})
                ON CONFLICT DO NOTHING`);
            }
            await audit(tx, u.employeeId, "PAZARLAMACI_ESLESME", `employee:${kisi}`, { eklenen: eklenen.map((i) => i.id), silinen });
            await notifyMatched(tx, kisi, eklenen, now);
          });
        }
        const [yeni] = await queryRows<MarketerRow>(db, sql`${marketerSelect} AND e.id = ${kisi}`);
        return toMarketer(yeni!);
      },
    );

    // ───── Pazarlamacının alanı ─────
    app.get(
      "/marketing/me/offerings",
      {
        schema: {
          tags,
          summary: "Pazarlamacının satabileceği işler: tanıtım, komisyon oranı, işi yapan birim",
          description: "Yalnızca eşlendiği etkin işler.",
          security,
          response: { 200: MyOfferingsResponse, ...errors },
        },
      },
      async (req) => {
        const u = req.authUser!;
        requirePazarlamaci(u);
        const rows = await queryRows<{ id: string; ad: string; aciklama: string; oran: number; birim: string | null; eslesme: Date }>(
          db,
          sql`SELECT o.id, o.ad, o.aciklama, o.komisyon_orani::float8 AS oran, b.ad AS birim, m.zaman AS eslesme
              FROM marketer_offerings m JOIN sales_offerings o ON o.id = m.offering_id LEFT JOIN org_units b ON b.id = o.birim_id
              WHERE m.employee_id = ${u.employeeId} AND o.aktif
              ORDER BY lower(o.ad)`,
        );
        return {
          isler: rows.map((r) => ({ id: r.id, ad: r.ad, aciklama: r.aciklama, komisyon_orani: r.oran, birim: r.birim, eslesme: r.eslesme.toISOString() })),
        };
      },
    );
  };
