/**
 * Dış pazarlamacı, 2. aşama (kullanıcı kararı, 9 Aralık 2026; migrations/0057_pazarlama_satis.sql): müşteri kaydı ve
 * 90 gün koruma, satış bildirimi ve onayı, satışın iç ekibe bağlanması.
 *
 * - Pazarlamacı (`/marketing/me/...`): müşterilerini kaydeder, satış bildirir, bekleyen satışını geri çeker.
 * - PAZARLAMA (şirket geneli): tüm müşteriler, satış onayı (oran kilitlenir, birim seçilir, koruma uzar), reddi ve
 *   onaylı satışın iptali.
 * - Muhasebe (MUHASEBE, 3. aşama): onaylı satışa tahsilat girer; komisyon = tahsilat × kilitli oran, tahsilat günü
 *   hakedişe KOMISYON kalemi olarak girer (src/payouts.ts). Ödenen tahsilat silinmez, tahsilatı olan satış iptal edilmez.
 * - Satışın bağlandığı birimde GOREV_ATA yetkisi olan (birim yöneticisi): birimine bağlanan satışları görür ve
 *   Görevler'den kart açarken kartı satışa bağlar (`satis_id`, src/routes/tasks.ts).
 */
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import {
  CollectionCreate,
  CollectionParams,
  CustomerCreate,
  CustomerParams,
  CustomersResponse,
  CustomerUpdate,
  ErrorResponse,
  MarketingCustomer,
  MarketingSale,
  MUSTERI_KORUMA_GUN,
  MyCustomersResponse,
  MySale,
  MySalesResponse,
  SaleApprove,
  SaleCreate,
  SaleParams,
  SaleReject,
  SalesQuery,
  SalesResponse,
} from "@gtts/api";
import { queryRows, rowsOf, type Db, type Exec } from "../db/client.js";
import { requireUser, type AuthUser, type UserAuthOptions } from "../auth/user-token.js";
import { covers } from "../auth/permissions.js";
import { HttpError } from "../http-error.js";
import { audit } from "../audit.js";
import { loadPreferences } from "../preferences.js";
import { requirePazarlamaci, yonetir } from "./marketing.js";

const errors = { 400: ErrorResponse, 401: ErrorResponse, 403: ErrorResponse, 404: ErrorResponse, 409: ErrorResponse, 503: ErrorResponse };
const security = [{ crmKullanici: [] }];
const tags = ["pazarlama"];

const MUSTERI_YOK = "Müşteri bulunamadı";
const SATIS_YOK = "Satış bulunamadı";
const ZATEN_KAYITLI = "Bu müşteriyi zaten kaydettin";
export const KORUMADA = "Bu müşteri başka bir pazarlamacının 90 günlük korumasında";
const KORUMA_GECTI = "Bu müşterinin koruması sona erdi ve başka bir pazarlamacıya geçti";
const ESLESMEMIS = "Bu işi satmak için eşlenmemişsin";
const PASIF_IS = "Pasif bir işe satış bildirilmez";
const SONUCLANDI = "Satış zaten sonuçlandı";
const YALNIZ_ONAYLI_IPTAL = "Yalnızca onaylanmış satış iptal edilir";
export const UNVAN_GECERSIZ = "Ünvan harf ya da rakam içermeli";
const VERGI_GECERSIZ = "Vergi numarası 5–20 harf ve rakamdan oluşmalı";
const ALAN_GECERSIZ = "Alan adı anlaşılmadı (ör. ornek.com.tr)";
const SATIS_GORME = "Satışları PAZARLAMA yetkisi olan ve satışın bağlandığı birimde görev atayan görür";
const YALNIZ_PAZARLAMA_KARAR = "Satış kararını yalnızca PAZARLAMA yetkisi olan verir";
const YALNIZ_MUHASEBE = "Tahsilatı yalnızca muhasebe girer";
const TAHSILAT_ONAYLI = "Yalnızca onaylanmış satışa tahsilat girilir";
const TAHSILAT_ASAR = "Tahsilatlar toplamı satış bedelini aşamaz";
const TAHSILAT_ILERI = "Tahsil tarihi ileri bir gün olamaz";
const TAHSILAT_YOK = "Tahsilat bulunamadı";
const TAHSILAT_ODENDI = "Hakedişte ödenen tahsilat silinmez";
const TAHSILATLI_IPTAL = "Tahsilatı olan satış iptal edilmez";
const ILAN_SENDE_DEGIL = "Bu ilan sende değil";
const ILAN_BASKA_IS = "İlan başka bir iş için";
const ILAN_BASKA_MUSTERI = "İlan başka bir müşteri için";
export const KART_BAGLI = "Satışa zaten bir görev kartı bağlı";
export const KART_ONAYLI = "Yalnızca onaylanmış satışa görev kartı bağlanır";
export const KART_YETKI = "Bu satışa görev kartı bağlama yetkin yok";

// ───────────── Müşteri anahtarları ─────────────

/** Ünvandaki şirket ekleri ve bağlaçlar: "ABC Yazılım Ltd. Şti." ile "ABC Yazılım" aynı müşteridir. */
const EKLER = new Set([
  "a", "s", "as", "ltd", "sti", "limited", "sirketi", "sirket", "ticaret", "tic", "san", "sanayi", "ve", "and",
  "inc", "llc", "gmbh", "corp", "co", "plc", "ag", "bv", "sa", "kg", "ug", "ltda", "holding",
]);

/** Türkçe harfler katlanır (ş → s, ı → i), noktalama ve şirket ekleri atılır; boşsa null. */
export function musteriAnahtari(unvan: string): string | null {
  const kelimeler = unvan
    .toLocaleLowerCase("tr")
    .replace(/ı/g, "i")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(" ")
    .filter(Boolean);
  if (!kelimeler.length) return null;
  const kalan = kelimeler.filter((k) => !EKLER.has(k));
  return (kalan.length ? kalan : kelimeler).join(" ").slice(0, 200);
}

/** Harf ve rakam dışındakiler atılır, büyük harf; 5–20 karakter değilse null. */
export function vergiNumarasi(v: string): string | null {
  const s = v.toUpperCase().replace(/[^0-9A-Z]/g, "");
  return s.length >= 5 && s.length <= 20 ? s : null;
}

/** Web adresinden, e-postadan ya da alan adından: protokol, www., yol ve kapı atılır; anlaşılmazsa null. */
export function alanAdi(v: string): string | null {
  let s = v.trim().toLowerCase();
  if (s.includes("@")) s = s.slice(s.lastIndexOf("@") + 1);
  s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//, "").replace(/^www\./, "");
  s = s.split(/[/?#:]/)[0] ?? "";
  return /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(s) && s.length <= 120 ? s : null;
}

interface Anahtarlar {
  ad: string;
  vergi: string | null;
  alan: string | null;
}

const eslesir = (a: Anahtarlar) =>
  sql`(c.ad_anahtar = ${a.ad} OR (${a.vergi}::text IS NOT NULL AND c.vergi_no = ${a.vergi}) OR (${a.alan}::text IS NOT NULL AND c.alan_adi = ${a.alan}))`;

/** Başka bir pazarlamacının koruması süren aynı müşteri var mı. */
export async function rakipKorumada(w: Exec, kisi: string, a: Anahtarlar): Promise<boolean> {
  const r = await rowsOf<{ x: number }>(
    w,
    sql`SELECT 1 AS x FROM marketing_customers c WHERE ${eslesir(a)} AND c.pazarlamaci_id <> ${kisi} AND c.koruma_bitis > now() LIMIT 1`,
  );
  return r.length > 0;
}

/** Satışın tahsilatları ve iptali tek sırayla değişir (bedel aşımı ve tahsilatlı iptal yarışı olmaz). */
const satisKilidi = (w: Exec, id: string) => w.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`pazarlama-satis:${id}`}))`);

/** Müşteri kaydı ve korumanın tek sırayla değişmesi (aynı müşteriyi iki pazarlamacı aynı anda kaydedemez). */
export const musteriKilidi = (w: Exec) => w.execute(sql`SELECT pg_advisory_xact_lock(hashtext('pazarlama-musteri'))`);

// ───────────── Satırlar ─────────────

interface CustomerRow {
  id: string;
  pazarlamaci_id: string;
  p_ad: string | null;
  p_sehir: string | null;
  unvan: string;
  vergi_no: string | null;
  alan_adi: string | null;
  yetkili: string;
  iletisim: string;
  notlar: string;
  koruma_bitis: Date;
  korunuyor: boolean;
  satis_sayisi: number;
  zaman: Date;
}

const customerSelect = sql`
  SELECT c.id, c.pazarlamaci_id, p.ad_soyad AS p_ad, p.sehir AS p_sehir, c.unvan, c.vergi_no, c.alan_adi, c.yetkili, c.iletisim,
         c.notlar, c.koruma_bitis, c.koruma_bitis > now() AS korunuyor, c.zaman,
         (SELECT count(*) FROM marketing_sales s WHERE s.musteri_id = c.id AND s.durum = 'ONAYLANDI')::int AS satis_sayisi
  FROM marketing_customers c JOIN employees p ON p.id = c.pazarlamaci_id`;

const toCustomer = (r: CustomerRow): MarketingCustomer => ({
  id: r.id,
  unvan: r.unvan,
  vergi_no: r.vergi_no,
  alan_adi: r.alan_adi,
  yetkili: r.yetkili,
  iletisim: r.iletisim,
  notlar: r.notlar,
  koruma_bitis: r.koruma_bitis.toISOString(),
  korunuyor: r.korunuyor,
  satis_sayisi: r.satis_sayisi,
  zaman: r.zaman.toISOString(),
});

interface SaleRow {
  id: string;
  pazarlamaci_id: string;
  p_ad: string | null;
  p_sehir: string | null;
  musteri_id: string;
  unvan: string;
  yetkili: string;
  iletisim: string;
  ad_anahtar: string;
  vergi_no: string | null;
  alan_adi: string | null;
  is_id: string;
  is_ad: string;
  is_birim_id: string | null;
  tutar: number;
  para_birimi: "USD" | "EUR" | "TRY";
  aciklama: string;
  durum: "BEKLIYOR" | "ONAYLANDI" | "REDDEDILDI" | "IPTAL";
  oran: number;
  katalog_orani: number;
  birim_id: string | null;
  birim_ad: string | null;
  birim_yonetici: string | null;
  task_id: string | null;
  task_baslik: string | null;
  task_durum: "ACIK" | "TAMAMLANDI" | "IPTAL" | null;
  ta_id: string | null;
  ta_ad: string | null;
  ta_sehir: string | null;
  karar_veren_id: string | null;
  k_ad: string | null;
  k_sehir: string | null;
  karar_zamani: Date | null;
  karar_notu: string;
  tahsilatlar: { id: string; tutar: number; para_birimi: "USD" | "EUR" | "TRY"; tahsil_tarihi: string; aciklama: string; komisyon: number; odendi: boolean }[];
  ilan_id: string | null;
  ilan_baslik: string | null;
  zaman: Date;
}

const saleSelect = sql`
  SELECT s.id, s.pazarlamaci_id, p.ad_soyad AS p_ad, p.sehir AS p_sehir,
         c.id AS musteri_id, c.unvan, c.yetkili, c.iletisim, c.ad_anahtar, c.vergi_no, c.alan_adi,
         o.id AS is_id, o.ad AS is_ad, o.birim_id AS is_birim_id,
         s.tutar::float8 AS tutar, s.para_birimi, s.aciklama, s.durum,
         coalesce(s.komisyon_orani, o.komisyon_orani)::float8 AS oran, o.komisyon_orani::float8 AS katalog_orani,
         s.birim_id, b.ad AS birim_ad, b.yonetici_id AS birim_yonetici,
         t.id AS task_id, t.baslik AS task_baslik, t.durum AS task_durum, ta.id AS ta_id, ta.ad_soyad AS ta_ad, ta.sehir AS ta_sehir,
         s.karar_veren_id, k.ad_soyad AS k_ad, k.sehir AS k_sehir, s.karar_zamani, s.karar_notu, s.zaman,
         coalesce((SELECT json_agg(json_build_object(
                     'id', c.id, 'tutar', c.tutar::float8, 'para_birimi', c.para_birimi, 'tahsil_tarihi', c.tahsil_tarihi::text,
                     'aciklama', c.aciklama, 'komisyon', round(c.tutar * coalesce(s.komisyon_orani, 0) / 100, 2)::float8,
                     'odendi', EXISTS (SELECT 1 FROM payout_lines l WHERE l.kalem = 'KOMISYON' AND l.kaynak_id = c.id AND NOT l.bekletildi))
                   ORDER BY c.tahsil_tarihi, c.zaman)
                   FROM marketing_collections c WHERE c.satis_id = s.id), '[]'::json) AS tahsilatlar,
         s.ilan_id, il.baslik AS ilan_baslik
  FROM marketing_sales s
  LEFT JOIN marketing_listings il ON il.id = s.ilan_id
  JOIN employees p ON p.id = s.pazarlamaci_id
  JOIN marketing_customers c ON c.id = s.musteri_id
  JOIN sales_offerings o ON o.id = s.offering_id
  LEFT JOIN org_units b ON b.id = s.birim_id
  LEFT JOIN tasks t ON t.id = s.task_id
  LEFT JOIN employees ta ON ta.id = t.atanan_id
  LEFT JOIN employees k ON k.id = s.karar_veren_id`;

const yuvarla = (n: number) => Math.round(n * 100) / 100;
const toplamlar = (r: SaleRow) => ({
  tahsil_edilen: yuvarla(r.tahsilatlar.reduce((t, c) => t + c.tutar, 0)),
  komisyon: yuvarla(r.tahsilatlar.reduce((t, c) => t + c.komisyon, 0)),
});

const toSale = (r: SaleRow): MarketingSale => ({
  id: r.id,
  pazarlamaci: { employee_id: r.pazarlamaci_id, ad_soyad: r.p_ad, sehir: r.p_sehir },
  musteri: { id: r.musteri_id, unvan: r.unvan, yetkili: r.yetkili, iletisim: r.iletisim },
  is: { id: r.is_id, ad: r.is_ad },
  tutar: r.tutar,
  para_birimi: r.para_birimi,
  aciklama: r.aciklama,
  durum: r.durum,
  komisyon_orani: r.oran,
  birim: r.birim_id ? { id: r.birim_id, ad: r.birim_ad } : null,
  gorev:
    r.task_id && r.ta_id
      ? { id: r.task_id, baslik: r.task_baslik ?? "", durum: r.task_durum ?? "ACIK", atanan: { employee_id: r.ta_id, ad_soyad: r.ta_ad, sehir: r.ta_sehir } }
      : null,
  karar:
    r.karar_zamani && r.karar_veren_id
      ? { veren: { employee_id: r.karar_veren_id, ad_soyad: r.k_ad, sehir: r.k_sehir }, zaman: r.karar_zamani.toISOString(), not: r.karar_notu }
      : null,
  ...toplamlar(r),
  tahsilatlar: r.tahsilatlar,
  ilan: r.ilan_id ? { id: r.ilan_id, baslik: r.ilan_baslik ?? "" } : null,
  zaman: r.zaman.toISOString(),
});

const toMySale = (r: SaleRow): MySale => ({
  id: r.id,
  musteri: { id: r.musteri_id, unvan: r.unvan },
  is: { id: r.is_id, ad: r.is_ad },
  tutar: r.tutar,
  para_birimi: r.para_birimi,
  aciklama: r.aciklama,
  durum: r.durum,
  komisyon_orani: r.oran,
  birim: r.birim_ad,
  is_durumu: r.task_durum,
  karar_zamani: r.karar_zamani?.toISOString() ?? null,
  karar_notu: r.karar_notu,
  ...toplamlar(r),
  tahsilatlar: r.tahsilatlar.map(({ aciklama: _, ...c }) => c),
  ilan: r.ilan_id ? { id: r.ilan_id, baslik: r.ilan_baslik ?? "" } : null,
  zaman: r.zaman.toISOString(),
});

async function loadSale(db: Db, id: string): Promise<SaleRow | null> {
  const [r] = await queryRows<SaleRow>(db, sql`${saleSelect} WHERE s.id = ${id}`);
  return r ?? null;
}

// ───────────── Bildirimler ─────────────

type Metin = { tr: [string, string]; en: [string, string] };

export async function bildir(w: Exec, alicilar: string[], anahtar: string, metin: Metin, baglanti: Record<string, string>): Promise<void> {
  const tercih = await loadPreferences(w, alicilar);
  for (const a of alicilar) {
    const [baslik, govde] = tercih.get(a)?.dil === "en" ? metin.en : metin.tr;
    await w.execute(sql`
      INSERT INTO notifications (alici_id, tur, anahtar, baslik, govde, baglanti)
      VALUES (${a}, 'PAZARLAMA', ${anahtar}, ${baslik.slice(0, 200)}, ${govde.slice(0, 1000)}, ${JSON.stringify(baglanti)}::jsonb)
      ON CONFLICT (alici_id, anahtar) DO NOTHING`);
  }
}

/** Şirket genelinde PAZARLAMA yetkisi olanlar: genel müdür ve kişiye ya da şablonla verilenler (kaldırılan hariç). */
export async function pazarlamaYoneticileri(w: Exec): Promise<string[]> {
  const r = await rowsOf<{ id: string }>(
    w,
    sql`SELECT e.id FROM employees e
        WHERE e.aktif AND e.imha_zamani IS NULL AND e.calisma_turu <> 'PAZARLAMACI'
          AND (e.id IN (SELECT yonetici_id FROM org_units WHERE ust_birim_id IS NULL AND tur = 'SIRKET' AND yonetici_id IS NOT NULL)
               OR (EXISTS (SELECT 1 FROM permission_assignments a LEFT JOIN permission_templates t ON t.id = a.template_id
                           WHERE a.employee_id = e.id AND a.birim_id IS NULL AND (a.yetki = 'PAZARLAMA' OR 'PAZARLAMA' = ANY(t.yetkiler)))
                   AND NOT EXISTS (SELECT 1 FROM permission_revokes r WHERE r.employee_id = e.id AND r.yetki = 'PAZARLAMA')))
        ORDER BY e.id`,
  );
  return r.map((x) => x.id);
}

export const tutarMetni = (n: number, pb: string, en: boolean) => `${n.toLocaleString(en ? "en-US" : "tr-TR", { maximumFractionDigits: 2 })} ${pb}`;
const oranMetni = (n: number, en: boolean) => (en ? `${n.toLocaleString("en-US")}%` : `%${n.toLocaleString("tr-TR")}`);

// ───────────── Görev kartı bağlama (src/routes/tasks.ts) ─────────────

/** Kart açarken satışa bağlama: satış onaylı ve kartsız olmalı; bağlayan PAZARLAMA ya da birimde GOREV_ATA. */
export async function satisKartaUygun(db: Db, u: AuthUser, satisId: string): Promise<void> {
  const s = await loadSale(db, satisId);
  if (!s) throw new HttpError(404, SATIS_YOK);
  if (!(yonetir(u) || (s.birim_id !== null && covers(u.yetki, "GOREV_ATA", s.birim_id)))) throw new HttpError(403, KART_YETKI);
  if (s.durum !== "ONAYLANDI") throw new HttpError(409, KART_ONAYLI);
  if (s.task_id) throw new HttpError(409, KART_BAGLI);
}

/** Aynı işlemde kartı satışa bağlar ve pazarlamacıya bildirir; bu arada bağlanmışsa 409. */
export async function satisaKartBagla(tx: Exec, satisId: string, taskId: string): Promise<void> {
  const [s] = await rowsOf<{ pazarlamaci_id: string; unvan: string; is_ad: string }>(
    tx,
    sql`UPDATE marketing_sales s SET task_id = ${taskId}
        FROM marketing_customers c, sales_offerings o
        WHERE s.id = ${satisId} AND s.durum = 'ONAYLANDI' AND s.task_id IS NULL AND c.id = s.musteri_id AND o.id = s.offering_id
        RETURNING s.pazarlamaci_id, c.unvan, o.ad AS is_ad`,
  );
  if (!s) throw new HttpError(409, KART_BAGLI);
  await bildir(
    tx,
    [s.pazarlamaci_id],
    `pazarlama-kart:${satisId}`,
    {
      tr: ["Satışın için iş başladı", `${s.unvan} — ${s.is_ad}: ekip işi planladı.`],
      en: ["Work started on your sale", `${s.unvan} — ${s.is_ad}: the team has planned the work.`],
    },
    { ekran: "satislarim" },
  );
}

// ───────────── Rotalar ─────────────

export const marketingSalesRoutes = (db: Db, auth: UserAuthOptions | null): FastifyPluginAsyncZod =>
  async (app) => {
    app.addHook("preHandler", requireUser(db, auth));

    // ───── Pazarlamacı: müşteriler ─────
    app.get(
      "/marketing/me/customers",
      { schema: { tags, summary: "Pazarlamacının müşterileri ve koruma süreleri", security, response: { 200: MyCustomersResponse, ...errors } } },
      async (req) => {
        const u = req.authUser!;
        requirePazarlamaci(u);
        const rows = await queryRows<CustomerRow>(db, sql`${customerSelect} WHERE c.pazarlamaci_id = ${u.employeeId} ORDER BY lower(c.unvan)`);
        return { musteriler: rows.map(toCustomer) };
      },
    );

    app.post(
      "/marketing/me/customers",
      {
        schema: {
          tags,
          summary: "Müşteri kaydet: ilk kaydeden 90 gün korunur",
          description:
            "Aynı müşteri ünvanla (Türkçe harfler katlanır, şirket ekleri ve noktalama atılır), vergi numarasıyla ya da alan " +
            "adıyla tanınır. Başka pazarlamacının koruması süren müşteri kaydedilemez (409); kimin olduğu söylenmez.",
          security,
          body: CustomerCreate,
          response: { 201: MarketingCustomer, ...errors },
        },
      },
      async (req, reply) => {
        const u = req.authUser!;
        requirePazarlamaci(u);
        const b = req.body;
        const ad = musteriAnahtari(b.unvan);
        if (!ad) throw new HttpError(400, UNVAN_GECERSIZ);
        const vergi = b.vergi_no ? vergiNumarasi(b.vergi_no) : null;
        if (b.vergi_no && !vergi) throw new HttpError(400, VERGI_GECERSIZ);
        const alan = b.alan_adi ? alanAdi(b.alan_adi) : null;
        if (b.alan_adi && !alan) throw new HttpError(400, ALAN_GECERSIZ);
        const a = { ad, vergi, alan };
        const id = randomUUID();
        await db.transaction(async (tx) => {
          await musteriKilidi(tx);
          const kendi = await rowsOf<{ x: number }>(tx, sql`SELECT 1 AS x FROM marketing_customers c WHERE ${eslesir(a)} AND c.pazarlamaci_id = ${u.employeeId} LIMIT 1`);
          if (kendi.length) throw new HttpError(409, ZATEN_KAYITLI);
          if (await rakipKorumada(tx, u.employeeId, a)) throw new HttpError(409, KORUMADA);
          await tx.execute(sql`
            INSERT INTO marketing_customers (id, pazarlamaci_id, unvan, ad_anahtar, vergi_no, alan_adi, yetkili, iletisim, notlar, koruma_bitis)
            VALUES (${id}, ${u.employeeId}, ${b.unvan}, ${ad}, ${vergi}, ${alan}, ${b.yetkili}, ${b.iletisim}, ${b.notlar},
                    now() + make_interval(days => ${MUSTERI_KORUMA_GUN}))`);
          await audit(tx, u.employeeId, "PAZARLAMA_MUSTERI", `marketing_customer:${id}`, { unvan: b.unvan, vergi_no: vergi, alan_adi: alan });
        });
        const [r] = await queryRows<CustomerRow>(db, sql`${customerSelect} WHERE c.id = ${id}`);
        return reply.code(201).send(toCustomer(r!));
      },
    );

    app.patch(
      "/marketing/me/customers/:id",
      {
        schema: {
          tags,
          summary: "Müşterinin iletişim bilgilerini ve notlarını değiştir",
          description: "Ünvan, vergi numarası ve alan adı korumanın dayanağıdır, değişmez.",
          security,
          params: CustomerParams,
          body: CustomerUpdate,
          response: { 200: MarketingCustomer, ...errors },
        },
      },
      async (req) => {
        const u = req.authUser!;
        requirePazarlamaci(u);
        const b = req.body;
        const set = [];
        if (b.yetkili !== undefined) set.push(sql`yetkili = ${b.yetkili}`);
        if (b.iletisim !== undefined) set.push(sql`iletisim = ${b.iletisim}`);
        if (b.notlar !== undefined) set.push(sql`notlar = ${b.notlar}`);
        const r = await db.execute(
          sql`UPDATE marketing_customers SET ${sql.join(set, sql`, `)} WHERE id = ${req.params.id} AND pazarlamaci_id = ${u.employeeId}`,
        );
        if (!r.rowCount) throw new HttpError(404, MUSTERI_YOK);
        const [c] = await queryRows<CustomerRow>(db, sql`${customerSelect} WHERE c.id = ${req.params.id}`);
        return toCustomer(c!);
      },
    );

    // ───── Pazarlamacı: satışlar ─────
    app.get(
      "/marketing/me/sales",
      {
        schema: {
          tags,
          summary: "Pazarlamacının satışları: durum, oran, işi yapan birim ve işin durumu",
          security,
          response: { 200: MySalesResponse, ...errors },
        },
      },
      async (req) => {
        const u = req.authUser!;
        requirePazarlamaci(u);
        const rows = await queryRows<SaleRow>(db, sql`${saleSelect} WHERE s.pazarlamaci_id = ${u.employeeId} ORDER BY s.zaman DESC LIMIT 500`);
        return { satislar: rows.map(toMySale) };
      },
    );

    app.post(
      "/marketing/me/sales",
      {
        schema: {
          tags,
          summary: "Satış bildir (PAZARLAMA onaylar)",
          description:
            "Kendi müşterine, eşlendiğin etkin bir iş için. Müşterinin koruması bitmiş ve başka pazarlamacı onu kaydetmişse " +
            "bildirilemez (409). Komisyon tahsilattan doğar; oran onayda katalogdan kilitlenir.",
          security,
          body: SaleCreate,
          response: { 201: MySale, ...errors },
        },
      },
      async (req, reply) => {
        const u = req.authUser!;
        requirePazarlamaci(u);
        const b = req.body;
        const [c] = await queryRows<{ id: string; unvan: string; ad_anahtar: string; vergi_no: string | null; alan_adi: string | null }>(
          db,
          sql`SELECT id, unvan, ad_anahtar, vergi_no, alan_adi FROM marketing_customers WHERE id = ${b.musteri_id} AND pazarlamaci_id = ${u.employeeId}`,
        );
        if (!c) throw new HttpError(404, MUSTERI_YOK);
        const [o] = await queryRows<{ ad: string; aktif: boolean; eslesik: boolean }>(
          db,
          sql`SELECT o.ad, o.aktif, EXISTS (SELECT 1 FROM marketer_offerings m WHERE m.offering_id = o.id AND m.employee_id = ${u.employeeId}) AS eslesik
              FROM sales_offerings o WHERE o.id = ${b.is_id}`,
        );
        if (!o || !o.eslesik) throw new HttpError(409, ESLESMEMIS);
        if (!o.aktif) throw new HttpError(409, PASIF_IS);
        if (b.ilan_id) {
          const [l] = await queryRows<{ alan_id: string | null; durum: string; offering_id: string | null; musteri_id: string | null }>(
            db,
            sql`SELECT alan_id, durum, offering_id, musteri_id FROM marketing_listings WHERE id = ${b.ilan_id}`,
          );
          if (!l || l.alan_id !== u.employeeId || l.durum !== "ALINDI") throw new HttpError(409, ILAN_SENDE_DEGIL);
          if (l.offering_id && l.offering_id !== b.is_id) throw new HttpError(409, ILAN_BASKA_IS);
          if (l.musteri_id && l.musteri_id !== c.id) throw new HttpError(409, ILAN_BASKA_MUSTERI);
        }
        const id = randomUUID();
        const [ben] = await queryRows<{ ad: string | null }>(db, sql`SELECT ad_soyad AS ad FROM employees WHERE id = ${u.employeeId}`);
        await db.transaction(async (tx) => {
          await musteriKilidi(tx);
          if (await rakipKorumada(tx, u.employeeId, { ad: c.ad_anahtar, vergi: c.vergi_no, alan: c.alan_adi })) throw new HttpError(409, KORUMA_GECTI);
          await tx.execute(sql`
            INSERT INTO marketing_sales (id, pazarlamaci_id, musteri_id, offering_id, tutar, para_birimi, aciklama, ilan_id)
            VALUES (${id}, ${u.employeeId}, ${c.id}, ${b.is_id}, ${b.tutar}, ${b.para_birimi}, ${b.aciklama}, ${b.ilan_id})`);
          await audit(tx, u.employeeId, "PAZARLAMA_SATIS", `marketing_sale:${id}`, { karar: "BILDIRIM", musteri: c.id, is: b.is_id, tutar: b.tutar, para_birimi: b.para_birimi });
          const kim = ben?.ad ?? "Pazarlamacı";
          await bildir(
            tx,
            (await pazarlamaYoneticileri(tx)).filter((x) => x !== u.employeeId),
            `pazarlama-satis:${id}`,
            {
              tr: ["Yeni satış bildirimi", `${kim}: ${c.unvan} — ${o.ad}, ${tutarMetni(b.tutar, b.para_birimi, false)}. Onayını bekliyor.`],
              en: ["New sale reported", `${kim}: ${c.unvan} — ${o.ad}, ${tutarMetni(b.tutar, b.para_birimi, true)}. Awaiting your approval.`],
            },
            { ekran: "pazarlama", sekme: "satislar" },
          );
        });
        return reply.code(201).send(toMySale((await loadSale(db, id))!));
      },
    );

    app.post(
      "/marketing/me/sales/:id/withdraw",
      {
        schema: {
          tags,
          summary: "Bekleyen satış bildirimini geri çek",
          security,
          params: SaleParams,
          response: { 200: MySale, ...errors },
        },
      },
      async (req) => {
        const u = req.authUser!;
        requirePazarlamaci(u);
        const s = await loadSale(db, req.params.id);
        if (!s || s.pazarlamaci_id !== u.employeeId) throw new HttpError(404, SATIS_YOK);
        await db.transaction(async (tx) => {
          const r = await tx.execute(sql`
            UPDATE marketing_sales SET durum = 'IPTAL', karar_veren_id = ${u.employeeId}, karar_zamani = now()
            WHERE id = ${s.id} AND durum = 'BEKLIYOR'`);
          if (!r.rowCount) throw new HttpError(409, SONUCLANDI);
          await audit(tx, u.employeeId, "PAZARLAMA_SATIS", `marketing_sale:${s.id}`, { karar: "GERI_CEKILDI" });
        });
        return toMySale((await loadSale(db, s.id))!);
      },
    );

    // ───── Şirket içi: müşteriler ve satışlar ─────
    app.get(
      "/marketing/customers",
      {
        schema: {
          tags,
          summary: "Pazarlamacıların kaydettiği tüm müşteriler ve koruma süreleri (PAZARLAMA)",
          security,
          response: { 200: CustomersResponse, ...errors },
        },
      },
      async (req) => {
        if (!yonetir(req.authUser!)) throw new HttpError(403, "Pazarlamayı yalnızca PAZARLAMA yetkisi olan yönetir");
        const rows = await queryRows<CustomerRow>(db, sql`${customerSelect} ORDER BY c.koruma_bitis > now() DESC, lower(c.unvan), c.zaman DESC LIMIT 2000`);
        return { musteriler: rows.map((r) => ({ ...toCustomer(r), pazarlamaci: { employee_id: r.pazarlamaci_id, ad_soyad: r.p_ad, sehir: r.p_sehir } })) };
      },
    );

    app.get(
      "/marketing/sales",
      {
        schema: {
          tags,
          summary: "Satışlar: PAZARLAMA ve muhasebe hepsini, birim yöneticisi (GOREV_ATA) birimine bağlananları görür",
          description: "Bekleyenler önce, sonra yeniden eskiye; en çok 500.",
          security,
          querystring: SalesQuery,
          response: { 200: SalesResponse, ...errors },
        },
      },
      async (req) => {
        const u = req.authUser!;
        const kosul = [];
        if (!yonetir(u) && !covers(u.yetki, "MUHASEBE", null)) {
          const k = u.yetki.yetkiler.get("GOREV_ATA");
          if (!k || u.pazarlamaci) throw new HttpError(403, SATIS_GORME);
          if (!k.sirket) kosul.push(sql`s.birim_id = ANY(${sql.param([...k.birimler])}::uuid[])`);
          else kosul.push(sql`s.birim_id IS NOT NULL`);
        }
        if (req.query.durum) kosul.push(sql`s.durum = ${req.query.durum}`);
        if (req.query.gorevsiz) kosul.push(sql`s.durum = 'ONAYLANDI' AND s.task_id IS NULL`);
        const where = kosul.length ? sql`WHERE ${sql.join(kosul, sql` AND `)}` : sql``;
        const rows = await queryRows<SaleRow>(db, sql`${saleSelect} ${where} ORDER BY s.durum = 'BEKLIYOR' DESC, s.zaman DESC LIMIT 500`);
        return { satislar: rows.map(toSale) };
      },
    );

    app.post(
      "/marketing/sales/:id/approve",
      {
        schema: {
          tags,
          summary: "Satışı onayla (PAZARLAMA): oran kilitlenir, birime bağlanır, koruma uzar",
          description:
            "Birim verilmezse katalogdaki birim. Müşterinin koruması onaydan itibaren 90 gün uzar. Pazarlamacıya ve birim " +
            "yöneticisine bildirim gider; birim yöneticisi Görevler'den kart açarken kartı satışa bağlar.",
          security,
          params: SaleParams,
          body: SaleApprove,
          response: { 200: MarketingSale, ...errors },
        },
      },
      async (req) => {
        const u = req.authUser!;
        if (!yonetir(u)) throw new HttpError(403, YALNIZ_PAZARLAMA_KARAR);
        const s = await loadSale(db, req.params.id);
        if (!s) throw new HttpError(404, SATIS_YOK);
        if (s.durum !== "BEKLIYOR") throw new HttpError(409, SONUCLANDI);
        const birim = req.body.birim_id === undefined ? s.is_birim_id : req.body.birim_id;
        let yonetici: string | null = null;
        if (birim) {
          const [b] = await queryRows<{ yonetici_id: string | null }>(db, sql`SELECT yonetici_id FROM org_units WHERE id = ${birim}`);
          if (!b) throw new HttpError(404, "Birim bulunamadı");
          yonetici = b.yonetici_id;
        }
        await db.transaction(async (tx) => {
          await musteriKilidi(tx);
          if (await rakipKorumada(tx, s.pazarlamaci_id, { ad: s.ad_anahtar, vergi: s.vergi_no, alan: s.alan_adi })) throw new HttpError(409, KORUMA_GECTI);
          const r = await tx.execute(sql`
            UPDATE marketing_sales SET durum = 'ONAYLANDI', komisyon_orani = ${s.katalog_orani}, birim_id = ${birim},
                   karar_veren_id = ${u.employeeId}, karar_zamani = now(), karar_notu = ${req.body.not}
            WHERE id = ${s.id} AND durum = 'BEKLIYOR'`);
          if (!r.rowCount) throw new HttpError(409, SONUCLANDI);
          await tx.execute(sql`
            UPDATE marketing_customers SET koruma_bitis = greatest(koruma_bitis, now() + make_interval(days => ${MUSTERI_KORUMA_GUN}))
            WHERE id = ${s.musteri_id}`);
          // İlana bağlı satış: ilan satılır (ilan primi ilk tahsilatla hakedişe girer).
          if (s.ilan_id) {
            await tx.execute(sql`
              UPDATE marketing_listings SET durum = 'SATILDI', satis_id = ${s.id}
              WHERE id = ${s.ilan_id} AND durum = 'ALINDI' AND alan_id = ${s.pazarlamaci_id}`);
          }
          await audit(tx, u.employeeId, "PAZARLAMA_SATIS", `marketing_sale:${s.id}`, { karar: "ONAYLANDI", komisyon_orani: s.katalog_orani, birim_id: birim });
          await bildir(
            tx,
            [s.pazarlamaci_id],
            `pazarlama-karar:${s.id}`,
            {
              tr: ["Satışın onaylandı", `${s.unvan} — ${s.is_ad}: komisyon oranın ${oranMetni(s.katalog_orani, false)}, her tahsilattan. Müşterinin koruması 90 gün uzadı.`],
              en: ["Your sale was approved", `${s.unvan} — ${s.is_ad}: your commission is ${oranMetni(s.katalog_orani, true)} of each collection. Customer protection extended by 90 days.`],
            },
            { ekran: "satislarim" },
          );
          if (yonetici && yonetici !== u.employeeId) {
            await bildir(
              tx,
              [yonetici],
              `pazarlama-birim:${s.id}`,
              {
                tr: ["Ekibine yeni satış bağlandı", `${s.unvan} — ${s.is_ad}. Görevler'den kart açarken satışı seçerek işi planla.`],
                en: ["A new sale was assigned to your team", `${s.unvan} — ${s.is_ad}. Plan the work by choosing the sale when opening a card in Tasks.`],
              },
              { ekran: "gorevler", satis: s.id },
            );
          }
        });
        return toSale((await loadSale(db, s.id))!);
      },
    );

    app.post(
      "/marketing/sales/:id/reject",
      {
        schema: {
          tags,
          summary: "Satışı gerekçesiyle reddet (PAZARLAMA)",
          security,
          params: SaleParams,
          body: SaleReject,
          response: { 200: MarketingSale, ...errors },
        },
      },
      async (req) => {
        const u = req.authUser!;
        if (!yonetir(u)) throw new HttpError(403, YALNIZ_PAZARLAMA_KARAR);
        const s = await loadSale(db, req.params.id);
        if (!s) throw new HttpError(404, SATIS_YOK);
        await db.transaction(async (tx) => {
          const r = await tx.execute(sql`
            UPDATE marketing_sales SET durum = 'REDDEDILDI', karar_veren_id = ${u.employeeId}, karar_zamani = now(), karar_notu = ${req.body.not}
            WHERE id = ${s.id} AND durum = 'BEKLIYOR'`);
          if (!r.rowCount) throw new HttpError(409, SONUCLANDI);
          await audit(tx, u.employeeId, "PAZARLAMA_SATIS", `marketing_sale:${s.id}`, { karar: "REDDEDILDI", not: req.body.not });
          await bildir(
            tx,
            [s.pazarlamaci_id],
            `pazarlama-karar:${s.id}`,
            {
              tr: ["Satışın reddedildi", `${s.unvan} — ${s.is_ad}. Gerekçe: ${req.body.not}`],
              en: ["Your sale was declined", `${s.unvan} — ${s.is_ad}. Reason: ${req.body.not}`],
            },
            { ekran: "satislarim" },
          );
        });
        return toSale((await loadSale(db, s.id))!);
      },
    );

    app.post(
      "/marketing/sales/:id/cancel",
      {
        schema: {
          tags,
          summary: "Onaylı satışı gerekçesiyle iptal et (PAZARLAMA)",
          description: "Müşteri vazgeçtiğinde; tahsilatı olan satış iptal edilmez. Bağlı görev kartı kendiliğinden kapanmaz.",
          security,
          params: SaleParams,
          body: SaleReject,
          response: { 200: MarketingSale, ...errors },
        },
      },
      async (req) => {
        const u = req.authUser!;
        if (!yonetir(u)) throw new HttpError(403, YALNIZ_PAZARLAMA_KARAR);
        const s = await loadSale(db, req.params.id);
        if (!s) throw new HttpError(404, SATIS_YOK);
        await db.transaction(async (tx) => {
          await satisKilidi(tx, s.id);
          const t = await rowsOf<{ x: number }>(tx, sql`SELECT 1 AS x FROM marketing_collections WHERE satis_id = ${s.id} LIMIT 1`);
          if (t.length) throw new HttpError(409, TAHSILATLI_IPTAL);
          // Satılan ilan üstlenende kalır: yeniden satış bildirebilir.
          await tx.execute(sql`UPDATE marketing_listings SET durum = 'ALINDI', satis_id = NULL WHERE satis_id = ${s.id}`);
          const r = await tx.execute(sql`
            UPDATE marketing_sales SET durum = 'IPTAL', karar_veren_id = ${u.employeeId}, karar_zamani = now(), karar_notu = ${req.body.not}
            WHERE id = ${s.id} AND durum = 'ONAYLANDI'`);
          if (!r.rowCount) throw new HttpError(409, YALNIZ_ONAYLI_IPTAL);
          await audit(tx, u.employeeId, "PAZARLAMA_SATIS", `marketing_sale:${s.id}`, { karar: "IPTAL", not: req.body.not });
          await bildir(
            tx,
            [s.pazarlamaci_id],
            `pazarlama-iptal:${s.id}`,
            {
              tr: ["Onaylı satışın iptal edildi", `${s.unvan} — ${s.is_ad}. Gerekçe: ${req.body.not}`],
              en: ["Your approved sale was cancelled", `${s.unvan} — ${s.is_ad}. Reason: ${req.body.not}`],
            },
            { ekran: "satislarim" },
          );
        });
        return toSale((await loadSale(db, s.id))!);
      },
    );

    // ───── Muhasebe: tahsilat ─────
    app.post(
      "/marketing/sales/:id/collections",
      {
        schema: {
          tags,
          summary: "Onaylı satışa tahsilat gir (MUHASEBE): komisyon doğar",
          description:
            "Tutar satışın para birimindedir; tahsilatlar toplamı satış bedelini aşamaz. Komisyon = tutar × satışın kilitli " +
            "oranı; tahsil günü ay sonu hakedişine KOMISYON kalemi olarak girer. Pazarlamacıya bildirilir.",
          security,
          params: SaleParams,
          body: CollectionCreate,
          response: { 201: MarketingSale, ...errors },
        },
      },
      async (req, reply) => {
        const u = req.authUser!;
        if (!covers(u.yetki, "MUHASEBE", null)) throw new HttpError(403, YALNIZ_MUHASEBE);
        const b = req.body;
        if (b.tahsil_tarihi > new Date(Date.now() + 86_400_000).toISOString().slice(0, 10)) throw new HttpError(400, TAHSILAT_ILERI);
        const s = await loadSale(db, req.params.id);
        if (!s) throw new HttpError(404, SATIS_YOK);
        const id = randomUUID();
        await db.transaction(async (tx) => {
          await satisKilidi(tx, s.id);
          const [g] = await rowsOf<{ durum: string; tutar: string; oran: string | null; toplam: string }>(
            tx,
            sql`SELECT s.durum, s.tutar::text AS tutar, s.komisyon_orani::text AS oran,
                       (SELECT coalesce(sum(c.tutar), 0) FROM marketing_collections c WHERE c.satis_id = s.id)::text AS toplam
                FROM marketing_sales s WHERE s.id = ${s.id}`,
          );
          if (g!.durum !== "ONAYLANDI") throw new HttpError(409, TAHSILAT_ONAYLI);
          if (Math.round((Number(g!.toplam) + b.tutar) * 100) > Math.round(Number(g!.tutar) * 100)) throw new HttpError(409, TAHSILAT_ASAR);
          await tx.execute(sql`
            INSERT INTO marketing_collections (id, satis_id, tutar, para_birimi, tahsil_tarihi, aciklama, giren_id)
            VALUES (${id}, ${s.id}, ${b.tutar}, ${s.para_birimi}, ${b.tahsil_tarihi}, ${b.aciklama}, ${u.employeeId})`);
          const komisyon = yuvarla((b.tutar * Number(g!.oran)) / 100);
          await audit(tx, u.employeeId, "PAZARLAMA_TAHSILAT", `marketing_collection:${id}`, { satis: s.id, tutar: b.tutar, para_birimi: s.para_birimi, tahsil_tarihi: b.tahsil_tarihi, komisyon });
          await bildir(
            tx,
            [s.pazarlamaci_id],
            `pazarlama-tahsilat:${id}`,
            {
              tr: ["Tahsilat girildi", `${s.unvan} — ${s.is_ad}: ${tutarMetni(b.tutar, s.para_birimi, false)} tahsil edildi, komisyonun ${tutarMetni(komisyon, s.para_birimi, false)}. Ay sonunda hakedişine girer.`],
              en: ["Payment collected", `${s.unvan} — ${s.is_ad}: ${tutarMetni(b.tutar, s.para_birimi, true)} collected, your commission is ${tutarMetni(komisyon, s.para_birimi, true)}. It is added to your earnings at month end.`],
            },
            { ekran: "satislarim" },
          );
        });
        return reply.code(201).send(toSale((await loadSale(db, s.id))!));
      },
    );

    app.delete(
      "/marketing/collections/:id",
      {
        schema: {
          tags,
          summary: "Yanlış girilen tahsilatı sil (MUHASEBE)",
          description: "Komisyonu kesinleşen bir hakedişte ödenen tahsilat silinmez (409).",
          security,
          params: CollectionParams,
          response: { 200: MarketingSale, ...errors },
        },
      },
      async (req) => {
        const u = req.authUser!;
        if (!covers(u.yetki, "MUHASEBE", null)) throw new HttpError(403, YALNIZ_MUHASEBE);
        const [c] = await queryRows<{ satis_id: string; tutar: number; tahsil_tarihi: string }>(
          db,
          sql`SELECT satis_id, tutar::float8 AS tutar, tahsil_tarihi::text AS tahsil_tarihi FROM marketing_collections WHERE id = ${req.params.id}`,
        );
        if (!c) throw new HttpError(404, TAHSILAT_YOK);
        await db.transaction(async (tx) => {
          await satisKilidi(tx, c.satis_id);
          const odendi = await rowsOf<{ x: number }>(
            tx,
            sql`SELECT 1 AS x FROM payout_lines WHERE kalem = 'KOMISYON' AND kaynak_id = ${req.params.id} AND NOT bekletildi LIMIT 1`,
          );
          if (odendi.length) throw new HttpError(409, TAHSILAT_ODENDI);
          await tx.execute(sql`DELETE FROM marketing_collections WHERE id = ${req.params.id}`);
          await audit(tx, u.employeeId, "PAZARLAMA_TAHSILAT", `marketing_collection:${req.params.id}`, { silindi: true, satis: c.satis_id, tutar: c.tutar, tahsil_tarihi: c.tahsil_tarihi });
        });
        return toSale((await loadSale(db, c.satis_id))!);
      },
    );
  };
