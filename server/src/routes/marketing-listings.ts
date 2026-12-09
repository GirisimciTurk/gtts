/**
 * Dış pazarlamacı, 4. aşama (kullanıcı kararı, 9 Aralık 2026; migrations/0059_pazarlama_ilan.sql): satış ilanları.
 *
 * - PAZARLAMA (`/marketing/listings`): ilan yayımlar (iş, müşteri adayı, ilan primi, son tarih) ve kapatır.
 * - Pazarlamacı (`/marketing/me/listings`): kendine açık ilanları görür, tek kişi üstlenir, vazgeçebilir. Adayın
 *   bilgileri yalnızca üstlenene görünür; aday üstlenenin müşterisi olarak 90 gün korunur. İlana bağlı satış
 *   onaylanınca ilan satılır; ilan primi satışın ilk tahsilatıyla hakedişe girer (src/payouts.ts).
 */
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { ErrorResponse, ListingCreate, ListingParams, ListingsResponse, MarketingListing, MUSTERI_KORUMA_GUN } from "@gtts/api";
import { queryRows, rowsOf, type Db, type Exec } from "../db/client.js";
import { requireUser, type UserAuthOptions } from "../auth/user-token.js";
import { HttpError } from "../http-error.js";
import { audit } from "../audit.js";
import { requirePazarlamaci, yonetir } from "./marketing.js";
import { bildir, KORUMADA, musteriAnahtari, musteriKilidi, pazarlamaYoneticileri, rakipKorumada, tutarMetni, UNVAN_GECERSIZ } from "./marketing-sales.js";

const errors = { 400: ErrorResponse, 401: ErrorResponse, 403: ErrorResponse, 404: ErrorResponse, 409: ErrorResponse, 503: ErrorResponse };
const security = [{ crmKullanici: [] }];
const tags = ["pazarlama"];

const YALNIZ_PAZARLAMA = "Pazarlamayı yalnızca PAZARLAMA yetkisi olan yönetir";
const ILAN_YOK = "İlan bulunamadı";
const IS_YOK = "İş bulunamadı";
const PASIF_ILAN = "Pasif bir işe ilan açılmaz";
const SON_TARIH_GECMIS = "Son tarih geçmiş olamaz";
const ALINAMAZ = "İlan başka bir pazarlamacıda ya da kapalı";
const SURESI_GECTI = "İlanın son tarihi geçti";
const PASIF_IS = "Pasif bir işin ilanı üstlenilmez";
const SENDE_DEGIL = "Bu ilan sende değil";
const BEKLEYEN_SATIS = "İlana bağlı onay bekleyen satış var";
const SATILDI = "Satılan ilan kapatılmaz";
const KAPALI = "İlan zaten kapalı";

interface ListingRow {
  id: string;
  baslik: string;
  aciklama: string;
  offering_id: string | null;
  is_ad: string | null;
  is_oran: number | null;
  musteri_unvan: string | null;
  yetkili: string;
  iletisim: string;
  prim: number | null;
  prim_para_birimi: "USD" | "EUR" | "TRY" | null;
  son_tarih: string | null;
  suresi_gecti: boolean;
  durum: "ACIK" | "ALINDI" | "SATILDI" | "KAPANDI";
  alan_id: string | null;
  a_ad: string | null;
  a_sehir: string | null;
  alma_zamani: Date | null;
  musteri_id: string | null;
  satis_id: string | null;
  satis_durum: "BEKLIYOR" | "ONAYLANDI" | "REDDEDILDI" | "IPTAL" | null;
  zaman: Date;
}

const listingSelect = sql`
  SELECT l.id, l.baslik, l.aciklama, l.offering_id, o.ad AS is_ad, o.komisyon_orani::float8 AS is_oran, l.musteri_unvan, l.yetkili,
         l.iletisim, l.prim::float8 AS prim, l.prim_para_birimi, l.son_tarih::text AS son_tarih,
         coalesce(l.son_tarih < (now() AT TIME ZONE 'Europe/Istanbul')::date, false) AS suresi_gecti, l.durum,
         l.alan_id, a.ad_soyad AS a_ad, a.sehir AS a_sehir, l.alma_zamani, l.musteri_id, l.satis_id, s.durum AS satis_durum, l.zaman
  FROM marketing_listings l
  LEFT JOIN sales_offerings o ON o.id = l.offering_id
  LEFT JOIN employees a ON a.id = l.alan_id
  LEFT JOIN marketing_sales s ON s.id = l.satis_id`;

/** Pazarlamacıya açık: işe bağlı değil ya da o işe eşlenmiş. */
const uygun = (kisi: string) =>
  sql`(l.offering_id IS NULL OR EXISTS (SELECT 1 FROM marketer_offerings m WHERE m.offering_id = l.offering_id AND m.employee_id = ${kisi}))`;

/** tam: PAZARLAMA görünümü; değilse aday ve üstlenen yalnızca üstlenene görünür. */
const toListing = (r: ListingRow, tam: boolean, izleyen: string): MarketingListing => {
  const benim = r.alan_id === izleyen;
  return {
    id: r.id,
    baslik: r.baslik,
    aciklama: r.aciklama,
    is: r.offering_id ? { id: r.offering_id, ad: r.is_ad ?? "", komisyon_orani: r.is_oran ?? 0 } : null,
    prim: r.prim !== null && r.prim_para_birimi ? { tutar: r.prim, para_birimi: r.prim_para_birimi } : null,
    son_tarih: r.son_tarih,
    suresi_gecti: r.suresi_gecti,
    durum: r.durum,
    aday_var: r.musteri_unvan !== null,
    aday: r.musteri_unvan !== null && (tam || benim) ? { unvan: r.musteri_unvan, yetkili: r.yetkili, iletisim: r.iletisim } : null,
    alan: r.alan_id && (tam || benim) ? { employee_id: r.alan_id, ad_soyad: r.a_ad, sehir: r.a_sehir } : null,
    benim,
    musteri_id: tam || benim ? r.musteri_id : null,
    satis: r.satis_id && r.satis_durum ? { id: r.satis_id, durum: r.satis_durum } : null,
    zaman: r.zaman.toISOString(),
  };
};

async function loadListing(w: Db | Exec, id: string): Promise<ListingRow | null> {
  const [r] = await rowsOf<ListingRow>(w as Exec, sql`${listingSelect} WHERE l.id = ${id}`);
  if (!r) return null;
  // rowsOf zaman damgalarını metin döndürür.
  return { ...r, zaman: new Date(r.zaman), alma_zamani: r.alma_zamani ? new Date(r.alma_zamani) : null };
}

const ilanKilidi = (w: Exec, id: string) => w.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`pazarlama-ilan:${id}`}))`);
const bugunIstanbul = () => new Date(Date.now() + 3 * 3_600_000).toISOString().slice(0, 10);

export const marketingListingRoutes = (db: Db, auth: UserAuthOptions | null): FastifyPluginAsyncZod =>
  async (app) => {
    app.addHook("preHandler", requireUser(db, auth));

    // ───── PAZARLAMA ─────
    app.get(
      "/marketing/listings",
      { schema: { tags, summary: "Satış ilanları (PAZARLAMA): adaylar ve üstlenenlerle", security, response: { 200: ListingsResponse, ...errors } } },
      async (req) => {
        const u = req.authUser!;
        if (!yonetir(u)) throw new HttpError(403, YALNIZ_PAZARLAMA);
        const rows = await queryRows<ListingRow>(
          db,
          sql`${listingSelect} ORDER BY CASE l.durum WHEN 'ACIK' THEN 0 WHEN 'ALINDI' THEN 1 ELSE 2 END, l.zaman DESC LIMIT 500`,
        );
        return { ilanlar: rows.map((r) => toListing(r, true, u.employeeId)) };
      },
    );

    app.post(
      "/marketing/listings",
      {
        schema: {
          tags,
          summary: "Satış ilanı yayımla (PAZARLAMA)",
          description:
            "İşe bağlı ilanı yalnızca o işe eşlenmiş pazarlamacılar, işsiz ilanı bütün pazarlamacılar görür ve bildirim alır. " +
            "Adayın bilgileri yalnızca üstlenene görünür. İlan primi, ilana bağlı satışın ilk tahsilatıyla hakedişe girer.",
          security,
          body: ListingCreate,
          response: { 201: MarketingListing, ...errors },
        },
      },
      async (req, reply) => {
        const u = req.authUser!;
        if (!yonetir(u)) throw new HttpError(403, YALNIZ_PAZARLAMA);
        const b = req.body;
        if (b.is_id) {
          const [o] = await queryRows<{ aktif: boolean }>(db, sql`SELECT aktif FROM sales_offerings WHERE id = ${b.is_id}`);
          if (!o) throw new HttpError(404, IS_YOK);
          if (!o.aktif) throw new HttpError(409, PASIF_ILAN);
        }
        if (b.aday && !musteriAnahtari(b.aday.unvan)) throw new HttpError(400, UNVAN_GECERSIZ);
        if (b.son_tarih && b.son_tarih < bugunIstanbul()) throw new HttpError(400, SON_TARIH_GECMIS);
        const id = randomUUID();
        await db.transaction(async (tx) => {
          await tx.execute(sql`
            INSERT INTO marketing_listings (id, baslik, aciklama, offering_id, musteri_unvan, yetkili, iletisim, prim, prim_para_birimi, son_tarih, yayimlayan_id)
            VALUES (${id}, ${b.baslik}, ${b.aciklama}, ${b.is_id}, ${b.aday?.unvan ?? null}, ${b.aday?.yetkili ?? ""}, ${b.aday?.iletisim ?? ""},
                    ${b.prim?.tutar ?? null}, ${b.prim?.para_birimi ?? null}, ${b.son_tarih}, ${u.employeeId})`);
          await audit(tx, u.employeeId, "PAZARLAMA_ILAN", `marketing_listing:${id}`, { yeni: b });
          const alicilar = await rowsOf<{ id: string }>(
            tx,
            sql`SELECT e.id FROM employees e
                WHERE e.calisma_turu = 'PAZARLAMACI' AND e.aktif AND e.imha_zamani IS NULL
                  AND (${b.is_id}::uuid IS NULL OR EXISTS (SELECT 1 FROM marketer_offerings m WHERE m.offering_id = ${b.is_id} AND m.employee_id = e.id))`,
          );
          const prim = (en: boolean) => (b.prim ? (en ? ` Listing bonus: ${tutarMetni(b.prim.tutar, b.prim.para_birimi, true)}.` : ` İlan primi: ${tutarMetni(b.prim.tutar, b.prim.para_birimi, false)}.`) : "");
          await bildir(
            tx,
            alicilar.map((a) => a.id),
            `pazarlama-ilan:${id}`,
            {
              tr: ["Yeni satış ilanı", `${b.baslik}.${prim(false)} İlk üstlenen alır.`],
              en: ["New sales listing", `${b.baslik}.${prim(true)} First to claim gets it.`],
            },
            { ekran: "ilanlar" },
          );
        });
        return reply.code(201).send(toListing((await loadListing(db, id))!, true, u.employeeId));
      },
    );

    app.post(
      "/marketing/listings/:id/close",
      {
        schema: {
          tags,
          summary: "İlanı kapat (PAZARLAMA)",
          description: "Açık ya da üstlenilmiş ilan kapanır; üstlenen müşterisini korur. Satılan ilan kapatılmaz.",
          security,
          params: ListingParams,
          response: { 200: MarketingListing, ...errors },
        },
      },
      async (req) => {
        const u = req.authUser!;
        if (!yonetir(u)) throw new HttpError(403, YALNIZ_PAZARLAMA);
        await db.transaction(async (tx) => {
          await ilanKilidi(tx, req.params.id);
          const l = await loadListing(tx, req.params.id);
          if (!l) throw new HttpError(404, ILAN_YOK);
          if (l.durum === "SATILDI") throw new HttpError(409, SATILDI);
          if (l.durum === "KAPANDI") throw new HttpError(409, KAPALI);
          await tx.execute(sql`UPDATE marketing_listings SET durum = 'KAPANDI', kapanis_zamani = now() WHERE id = ${l.id}`);
          await audit(tx, u.employeeId, "PAZARLAMA_ILAN", `marketing_listing:${l.id}`, { kapandi: true, onceki: l.durum });
          if (l.alan_id) {
            await bildir(
              tx,
              [l.alan_id],
              `pazarlama-ilan-kapandi:${l.id}`,
              {
                tr: ["Üstlendiğin ilan kapatıldı", `${l.baslik}. Müşterin kayıtlı kalır, koruması sürer.`],
                en: ["A listing you claimed was closed", `${l.baslik}. Your customer stays registered and protected.`],
              },
              { ekran: "ilanlar" },
            );
          }
        });
        return toListing((await loadListing(db, req.params.id))!, true, u.employeeId);
      },
    );

    // ───── Pazarlamacı ─────
    app.get(
      "/marketing/me/listings",
      {
        schema: {
          tags,
          summary: "Pazarlamacıya açık satış ilanları ve üstlendikleri",
          description: "Açık ve süresi geçmemiş ilanlar (işe bağlıysa o işe eşlenmişse) ile üstlendiği ilanlar.",
          security,
          response: { 200: ListingsResponse, ...errors },
        },
      },
      async (req) => {
        const u = req.authUser!;
        requirePazarlamaci(u);
        const rows = await queryRows<ListingRow>(
          db,
          sql`${listingSelect}
              WHERE (l.durum = 'ACIK' AND ${uygun(u.employeeId)} AND (l.son_tarih IS NULL OR l.son_tarih >= (now() AT TIME ZONE 'Europe/Istanbul')::date))
                 OR l.alan_id = ${u.employeeId}
              ORDER BY l.durum = 'ACIK' DESC, l.zaman DESC LIMIT 500`,
        );
        return { ilanlar: rows.map((r) => toListing(r, false, u.employeeId)) };
      },
    );

    app.post(
      "/marketing/me/listings/:id/claim",
      {
        schema: {
          tags,
          summary: "İlanı üstlen: ilk üstlenen alır",
          description:
            "Aday varsa üstlenenin müşterisi olarak kaydedilir ve 90 gün korunur (kendi kaydı varsa o kullanılır, koruması uzar). " +
            "Başka pazarlamacının koruması süren adayın ilanı üstlenilemez (409).",
          security,
          params: ListingParams,
          response: { 200: MarketingListing, ...errors },
        },
      },
      async (req) => {
        const u = req.authUser!;
        requirePazarlamaci(u);
        const [ben] = await queryRows<{ ad: string | null }>(db, sql`SELECT ad_soyad AS ad FROM employees WHERE id = ${u.employeeId}`);
        await db.transaction(async (tx) => {
          await ilanKilidi(tx, req.params.id);
          await musteriKilidi(tx);
          const [l] = await rowsOf<ListingRow & { gorur: boolean; is_aktif: boolean | null }>(
            tx,
            sql`SELECT x.*, ${uygun(u.employeeId)} AS gorur, (SELECT aktif FROM sales_offerings WHERE id = l.offering_id) AS is_aktif
                FROM (${listingSelect} WHERE l.id = ${req.params.id}) x JOIN marketing_listings l ON l.id = x.id`,
          );
          if (!l || !l.gorur) throw new HttpError(404, ILAN_YOK);
          if (l.durum !== "ACIK") throw new HttpError(409, ALINAMAZ);
          if (l.suresi_gecti) throw new HttpError(409, SURESI_GECTI);
          if (l.is_aktif === false) throw new HttpError(409, PASIF_IS);
          let musteri: string | null = null;
          if (l.musteri_unvan) {
            const a = { ad: musteriAnahtari(l.musteri_unvan)!, vergi: null, alan: null };
            const [kendi] = await rowsOf<{ id: string }>(
              tx,
              sql`SELECT id FROM marketing_customers WHERE pazarlamaci_id = ${u.employeeId} AND ad_anahtar = ${a.ad}`,
            );
            if (await rakipKorumada(tx, u.employeeId, a)) throw new HttpError(409, KORUMADA);
            if (kendi) {
              musteri = kendi.id;
              await tx.execute(sql`
                UPDATE marketing_customers SET koruma_bitis = greatest(koruma_bitis, now() + make_interval(days => ${MUSTERI_KORUMA_GUN}))
                WHERE id = ${kendi.id}`);
            } else {
              musteri = randomUUID();
              await tx.execute(sql`
                INSERT INTO marketing_customers (id, pazarlamaci_id, unvan, ad_anahtar, yetkili, iletisim, notlar, koruma_bitis)
                VALUES (${musteri}, ${u.employeeId}, ${l.musteri_unvan}, ${a.ad}, ${l.yetkili}, ${l.iletisim}, ${`İlandan: ${l.baslik}`.slice(0, 2000)},
                        now() + make_interval(days => ${MUSTERI_KORUMA_GUN}))`);
            }
          }
          await tx.execute(sql`
            UPDATE marketing_listings SET durum = 'ALINDI', alan_id = ${u.employeeId}, alma_zamani = now(), musteri_id = ${musteri}
            WHERE id = ${l.id}`);
          await audit(tx, u.employeeId, "PAZARLAMA_ILAN", `marketing_listing:${l.id}`, { ustlendi: true, musteri });
          const kim = ben?.ad ?? "Pazarlamacı";
          await bildir(
            tx,
            await pazarlamaYoneticileri(tx),
            `pazarlama-ilan-alindi:${l.id}:${Date.now()}`,
            { tr: ["Satış ilanı üstlenildi", `${l.baslik} — ${kim}`], en: ["Sales listing claimed", `${l.baslik} — ${kim}`] },
            { ekran: "pazarlama", sekme: "ilanlar" },
          );
        });
        const [r] = await queryRows<ListingRow>(db, sql`${listingSelect} WHERE l.id = ${req.params.id}`);
        return toListing(r!, false, u.employeeId);
      },
    );

    app.post(
      "/marketing/me/listings/:id/release",
      {
        schema: {
          tags,
          summary: "Üstlenilen ilandan vazgeç: ilan yeniden açılır",
          description: "Onay bekleyen satışı olan ilandan vazgeçilmez. Adaydan oluşan ve satışı olmayan müşterinin koruması biter.",
          security,
          params: ListingParams,
          response: { 200: MarketingListing, ...errors },
        },
      },
      async (req) => {
        const u = req.authUser!;
        requirePazarlamaci(u);
        await db.transaction(async (tx) => {
          await ilanKilidi(tx, req.params.id);
          const l = await loadListing(tx, req.params.id);
          if (!l || l.alan_id !== u.employeeId) throw new HttpError(404, ILAN_YOK);
          if (l.durum !== "ALINDI") throw new HttpError(409, SENDE_DEGIL);
          const bekleyen = await rowsOf<{ x: number }>(tx, sql`SELECT 1 AS x FROM marketing_sales WHERE ilan_id = ${l.id} AND durum = 'BEKLIYOR' LIMIT 1`);
          if (bekleyen.length) throw new HttpError(409, BEKLEYEN_SATIS);
          if (l.musteri_id) {
            // Üstlenirken oluşan ve hiç satışı olmayan müşterinin koruması biter (aday başkasına açılır).
            await tx.execute(sql`
              UPDATE marketing_customers c SET koruma_bitis = now()
              WHERE c.id = ${l.musteri_id} AND c.zaman >= ${l.alma_zamani!.toISOString()}::timestamptz - interval '1 second'
                AND NOT EXISTS (SELECT 1 FROM marketing_sales s WHERE s.musteri_id = c.id AND s.durum IN ('BEKLIYOR', 'ONAYLANDI'))`);
          }
          await tx.execute(sql`UPDATE marketing_listings SET durum = 'ACIK', alan_id = NULL, alma_zamani = NULL, musteri_id = NULL WHERE id = ${l.id}`);
          await audit(tx, u.employeeId, "PAZARLAMA_ILAN", `marketing_listing:${l.id}`, { vazgecti: true });
        });
        const [r] = await queryRows<ListingRow>(db, sql`${listingSelect} WHERE l.id = ${req.params.id}`);
        return toListing(r!, false, u.employeeId);
      },
    );
  };
