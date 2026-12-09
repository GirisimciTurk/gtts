/**
 * Hakediş ve muhasebe aktarımı uç noktaları (SynergyHub 6. aşama, src/payouts.ts). Ödeme profilini ve ay sonunu
 * muhasebe yönetir (İK görür); kişi kendi profilini ve hakedişini görür. Kesinleşen ay değişmez; kalemler, toplu
 * ödeme listesi CSV ya da Excel olarak alınır.
 */
import { sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import {
  ErrorResponse,
  MyPayoutsResponse,
  type CalismaTuru,
  PaymentProfile,
  PaymentProfileParams,
  PaymentProfilesResponse,
  PaymentProfileUpdate,
  PayoutExportQuery,
  PayoutPreviewQuery,
  PayoutPreviewResponse,
  PayoutRunCreate,
  PayoutRunParams,
  PayoutRunResponse,
  PayoutRunsResponse,
  ULKE_BELGELERI,
  type Payout,
  type PayoutLine,
  type PayoutRun,
} from "@gtts/api";
import { queryRows, type Db } from "../db/client.js";
import { requireUser, type AuthUser, type UserAuthOptions } from "../auth/user-token.js";
import { HttpError } from "../http-error.js";
import { audit } from "../audit.js";
import { loadPreferences } from "../preferences.js";
import { ayinSonu, yerelTarih } from "../achievements.js";
import { buildPayouts, kupaAdi, payoutPeople, payoutSources, totals, type Executor, type Kurlar, type ParaBirimi } from "../payouts.js";
import { csv } from "../reports/csv.js";
import { XLSX_TURU } from "./reports.js";
import { xlsx, type Sayfa } from "../reports/xlsx.js";

const errors = { 400: ErrorResponse, 401: ErrorResponse, 403: ErrorResponse, 404: ErrorResponse, 409: ErrorResponse, 503: ErrorResponse };
const security = [{ crmKullanici: [] }];
const muhasebe = (u: AuthUser) => u.roller.has("MUHASEBE");
const goruntuler = (u: AuthUser) => u.roller.has("MUHASEBE") || u.roller.has("IK");
const YALNIZ_MUHASEBE = "Hakedişi ve ödeme profillerini yalnızca muhasebe yönetir";
const YALNIZ_GORUR = "Hakedişleri yalnızca muhasebe ve İK görür";

interface ProfilRow {
  employee_id: string;
  ulke: PaymentProfile["ulke"];
  para_birimi: PaymentProfile["para_birimi"];
  saatlik_ucret: number | null;
  belge_turu: PaymentProfile["belge_turu"];
  vergi_kaydi_tarihi: string | null;
  dogrulayan_id: string | null;
  dogrulayan_ad: string | null;
  dogrulayan_sehir: string | null;
  guncelleme: Date;
}
const profilSelect = (where: SQL) => sql`
  SELECT p.employee_id, p.ulke, p.para_birimi, p.saatlik_ucret::float8 AS saatlik_ucret, p.belge_turu,
         p.vergi_kaydi_tarihi::text AS vergi_kaydi_tarihi, p.vergi_kaydi_dogrulayan AS dogrulayan_id,
         d.ad_soyad AS dogrulayan_ad, d.sehir AS dogrulayan_sehir, p.guncelleme
  FROM payment_profiles p LEFT JOIN employees d ON d.id = p.vergi_kaydi_dogrulayan
  WHERE ${where}`;
const toProfil = (r: ProfilRow): PaymentProfile => ({
  ulke: r.ulke,
  para_birimi: r.para_birimi,
  saatlik_ucret: r.saatlik_ucret,
  belge_turu: r.belge_turu,
  vergi_kaydi:
    r.vergi_kaydi_tarihi && r.dogrulayan_id
      ? { tarih: r.vergi_kaydi_tarihi, dogrulayan: { employee_id: r.dogrulayan_id, ad_soyad: r.dogrulayan_ad, sehir: r.dogrulayan_sehir } }
      : null,
  guncelleme: r.guncelleme.toISOString(),
});

interface HakedisRow {
  id: string;
  ay: string;
  employee_id: string;
  crm_personel_id: string;
  ad_soyad: string | null;
  sehir: string | null;
  calisma_turu: Payout["calisma_turu"];
  odeme_turu: Payout["odeme_turu"];
  ulke: Payout["ulke"];
  belge_turu: Payout["belge_turu"];
  para_birimi: Payout["para_birimi"];
  toplam: number;
  durum: Payout["durum"];
  bekletme_nedeni: Payout["bekletme_nedeni"];
  kur_eur: number;
  kur_try: number;
}
interface KalemRow extends Omit<PayoutLine, "odeme_tutari"> {
  payout_id: string;
  odeme_tutari: number;
}

/** Kesinleşen hakedişler, kalemleriyle. */
async function loadPayouts(db: Executor, where: SQL, limit = 1000): Promise<(Payout & { kur_eur: number; kur_try: number })[]> {
  const rows = (await db.execute(sql`
    SELECT h.id, to_char(h.ay, 'YYYY-MM') AS ay, h.employee_id, e.crm_personel_id, e.ad_soyad, e.sehir, h.calisma_turu, h.odeme_turu,
           h.ulke, h.belge_turu, h.para_birimi, h.toplam::float8 AS toplam, h.durum, h.bekletme_nedeni,
           r.kur_eur::float8 AS kur_eur, r.kur_try::float8 AS kur_try
    FROM payouts h JOIN employees e ON e.id = h.employee_id JOIN payout_runs r ON r.ay = h.ay
    WHERE ${where}
    ORDER BY h.ay DESC, e.ad_soyad, e.crm_personel_id, h.calisma_turu
    LIMIT ${limit}`)).rows as unknown as HakedisRow[];
  if (!rows.length) return [];
  const kalemler = (await db.execute(sql`
    SELECT payout_id, kalem, kaynak_id, gun::text AS gun, aciklama, miktar::float8 AS miktar, birim_tutar::float8 AS birim_tutar,
           tutar::float8 AS tutar, para_birimi, odeme_tutari::float8 AS odeme_tutari
    FROM payout_lines WHERE payout_id = ANY(${sql.param(rows.map((r) => r.id))}::uuid[])
    ORDER BY gun, kalem, id`)).rows as unknown as KalemRow[];
  return rows.map((r) => ({
    id: r.id,
    ay: r.ay,
    calisan: { employee_id: r.employee_id, ad_soyad: r.ad_soyad, sehir: r.sehir },
    crm_personel_id: r.crm_personel_id,
    calisma_turu: r.calisma_turu,
    odeme_turu: r.odeme_turu,
    ulke: r.ulke,
    belge_turu: r.belge_turu,
    para_birimi: r.para_birimi,
    toplam: r.toplam,
    durum: r.durum,
    bekletme_nedeni: r.bekletme_nedeni,
    kur_eur: r.kur_eur,
    kur_try: r.kur_try,
    kalemler: kalemler.filter((k) => k.payout_id === r.id).map(({ payout_id: _p, ...k }) => k),
  }));
}

interface RunRow {
  ay: string;
  kur_eur: number;
  kur_try: number;
  kesinlestiren_id: string;
  ad_soyad: string | null;
  sehir: string | null;
  zaman: string;
}
async function loadRuns(db: Executor, where: SQL): Promise<PayoutRun[]> {
  const runs = (await db.execute(sql`
    SELECT to_char(r.ay, 'YYYY-MM') AS ay, r.kur_eur::float8 AS kur_eur, r.kur_try::float8 AS kur_try, r.kesinlestiren_id,
           e.ad_soyad, e.sehir, to_char(r.zaman AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS zaman
    FROM payout_runs r JOIN employees e ON e.id = r.kesinlestiren_id
    WHERE ${where} ORDER BY r.ay DESC`)).rows as unknown as RunRow[];
  if (!runs.length) return [];
  const t = (await db.execute(sql`
    SELECT to_char(ay, 'YYYY-MM') AS ay, durum, para_birimi, count(*)::int AS kisi, sum(toplam)::float8 AS tutar
    FROM payouts WHERE ay = ANY(${sql.param(runs.map((r) => `${r.ay}-01`))}::date[])
    GROUP BY ay, durum, para_birimi ORDER BY durum, para_birimi`)).rows as unknown as {
    ay: string;
    durum: Payout["durum"];
    para_birimi: ParaBirimi;
    kisi: number;
    tutar: number;
  }[];
  return runs.map((r) => ({
    ay: r.ay,
    kur_eur: r.kur_eur,
    kur_try: r.kur_try,
    kesinlestiren: { employee_id: r.kesinlestiren_id, ad_soyad: r.ad_soyad, sehir: r.sehir },
    zaman: r.zaman,
    toplamlar: t.filter((x) => x.ay === r.ay).map(({ ay: _a, ...x }) => ({ ...x, tutar: Math.round(x.tutar * 100) / 100 })),
  }));
}

const ayEkle = (ay: string, n: number) => {
  const [y, m] = ay.split("-").map(Number) as [number, number];
  return new Date(Date.UTC(y, m - 1 + n, 1)).toISOString().slice(0, 7);
};

// ───────────── Dışa aktarım ─────────────

const ETIKET = {
  tr: {
    kalemler: ["Ay", "Personel no", "Ad soyad", "Şehir", "Çalışma türü", "Ödeme türü", "Ülke", "Belge türü", "Durum", "Kalem", "Gün", "Açıklama", "Miktar", "Birim tutar", "Para birimi", "Tutar", "Ödeme para birimi", "Ödeme tutarı"],
    toplu: ["Personel no", "Ad soyad", "Şehir", "Ülke", "Belge türü", "Belge notu", "Para birimi", "Tutar", "Açıklama"],
    aciklama: (ay: string) => `SynergyHub hakedişi ${ay}`,
    calisma: { TAM_ZAMANLI: "Tam zamanlı", SERBEST: "Serbest uzman", PAZARLAMACI: "Pazarlamacı" },
    odeme: { PERFORMANS_PRIMI: "Performans primi (bordro)", HIZMET_BEDELI: "Hizmet bedeli (fatura)" },
    durum: { ODENECEK: "Ödenecek", BORDRO: "Bordroya", BEKLETILDI: "Bekletildi" },
    neden: { ODEME_PROFILI_YOK: "ödeme profili yok", VERGI_KAYDI_YOK: "vergi kaydı doğrulanmadı", SAATLIK_UCRET_YOK: "saatlik ücret yok" },
    kalem: {
      SAAT: "Onaylı saat",
      STORY_POINT: "Story point primi",
      KUPA: "Kupa ödülü",
      ACIK_GOREV: "Açık Görev ödülü",
      BASARI_ODULU: "Başarı ödülü",
      SABIT_UCRET: "Sabit ücretli iş",
      KOMISYON: "Satış komisyonu",
      ILAN_PRIMI: "Satış ilanı primi",
    },
    belge: {
      E_SMM: "e-Serbest Meslek Makbuzu",
      E_ARSIV: "e-Arşiv / e-Fatura",
      REVERSE_CHARGE: "AB ters ibraz faturası (Reverse Charge)",
      W8BEN: "W-8BEN ödeme dökümü",
      W9_1099NEC: "W-9 / 1099-NEC ödeme dökümü",
    },
    not: {
      E_SMM: "Serbest uzman e-SMM düzenler; stopaj ve KDV muhasebece uygulanır",
      E_ARSIV: "Serbest uzman şahıs şirketinden e-Arşiv / e-Fatura düzenler",
      REVERSE_CHARGE: "KDV'siz fatura; ters ibraz notu ve USt-IdNr. ile",
      W8BEN: "Ödeme dökümü; W-8BEN formu dosyada olmalı",
      W9_1099NEC: "Ödeme dökümü; W-9 dosyada, yıl sonunda 1099-NEC",
    },
  },
  en: {
    kalemler: ["Month", "Employee no", "Name", "City", "Work type", "Payment type", "Country", "Document", "Status", "Item", "Day", "Description", "Quantity", "Unit amount", "Currency", "Amount", "Payment currency", "Payment amount"],
    toplu: ["Employee no", "Name", "City", "Country", "Document", "Document note", "Currency", "Amount", "Description"],
    aciklama: (ay: string) => `SynergyHub earnings ${ay}`,
    calisma: { TAM_ZAMANLI: "Full-time", SERBEST: "Freelancer", PAZARLAMACI: "Marketer" },
    odeme: { PERFORMANS_PRIMI: "Performance bonus (payroll)", HIZMET_BEDELI: "Service fee (invoice)" },
    durum: { ODENECEK: "To pay", BORDRO: "To payroll", BEKLETILDI: "On hold" },
    neden: { ODEME_PROFILI_YOK: "no payment profile", VERGI_KAYDI_YOK: "tax registration not verified", SAATLIK_UCRET_YOK: "no hourly rate" },
    kalem: {
      SAAT: "Approved hours",
      STORY_POINT: "Story point bonus",
      KUPA: "Trophy reward",
      ACIK_GOREV: "Open Task reward",
      BASARI_ODULU: "Achievement award",
      SABIT_UCRET: "Fixed-price work",
      KOMISYON: "Sales commission",
      ILAN_PRIMI: "Sales listing bonus",
    },
    belge: {
      E_SMM: "e-Freelance receipt (e-SMM)",
      E_ARSIV: "e-Archive / e-Invoice",
      REVERSE_CHARGE: "EU reverse-charge invoice",
      W8BEN: "W-8BEN payment statement",
      W9_1099NEC: "W-9 / 1099-NEC payment statement",
    },
    not: {
      E_SMM: "Freelancer issues an e-SMM; withholding and VAT applied by accounting",
      E_ARSIV: "Freelancer issues an e-Archive / e-Invoice from their sole proprietorship",
      REVERSE_CHARGE: "Invoice without VAT; reverse-charge note and VAT ID",
      W8BEN: "Payment statement; W-8BEN must be on file",
      W9_1099NEC: "Payment statement; W-9 on file, 1099-NEC at year end",
    },
  },
} as const;

function exportSheet(ay: string, hakedisler: Payout[], tur: "KALEMLER" | "TOPLU_ODEME", dil: "tr" | "en"): Sayfa {
  const L = ETIKET[dil];
  if (tur === "TOPLU_ODEME") {
    return {
      ad: dil === "en" ? "Bulk payment" : "Toplu ödeme",
      basliklar: [...L.toplu],
      bicimler: [null, null, null, null, null, null, null, "iki", null],
      satirlar: hakedisler
        .filter((h) => h.durum === "ODENECEK" && h.toplam > 0)
        .map((h) => [
          h.crm_personel_id, h.calisan.ad_soyad, h.calisan.sehir, h.ulke, h.belge_turu ? L.belge[h.belge_turu] : null,
          h.belge_turu ? L.not[h.belge_turu] : null, h.para_birimi, h.toplam, L.aciklama(ay),
        ]),
    };
  }
  return {
    ad: dil === "en" ? "Items" : "Kalemler",
    basliklar: [...L.kalemler],
    bicimler: [null, null, null, null, null, null, null, null, null, null, null, null, "iki", "iki", null, "iki", null, "iki"],
    satirlar: hakedisler.flatMap((h) =>
      h.kalemler.map((k) => [
        ay, h.crm_personel_id, h.calisan.ad_soyad, h.calisan.sehir, L.calisma[h.calisma_turu], L.odeme[h.odeme_turu], h.ulke,
        h.belge_turu ? L.belge[h.belge_turu] : null,
        h.durum === "BEKLETILDI" && h.bekletme_nedeni ? `${L.durum.BEKLETILDI}: ${L.neden[h.bekletme_nedeni]}` : L.durum[h.durum],
        L.kalem[k.kalem], k.gun, k.aciklama, k.miktar, k.birim_tutar, k.para_birimi, k.tutar, h.para_birimi, k.odeme_tutari,
      ]),
    ),
  };
}

// ───────────── Uç noktalar ─────────────

export const payoutRoutes = (db: Db, auth: UserAuthOptions | null): FastifyPluginAsyncZod =>
  async (app) => {
    app.addHook("preHandler", requireUser(db, auth));

    /** Kesinleştirilemiyorsa nedeni. */
    async function engel(db: Executor, ay: string, user: AuthUser): Promise<string | null> {
      if (ay >= yerelTarih(new Date(), user.saatDilimi).slice(0, 7)) return "Ay bitmeden hakediş kesinleşmez";
      const [r] = (await db.execute(sql`
        SELECT (SELECT max(ay) FROM payout_runs)::text AS son, (SELECT max(ay) + interval '1 month' FROM payout_runs)::date::text AS sonraki,
               EXISTS (SELECT 1 FROM achievement_periods WHERE tur = 'AY' AND donem = ${`${ay}-01`}::date) AS bp`)).rows as {
        son: string | null;
        sonraki: string | null;
        bp: boolean;
      }[];
      if (r?.son && r.son >= `${ay}-01`) return "Bu ay ya da sonraki bir ay kesinleşti; hakediş aylar sırasıyla kesinleşir";
      if (r?.sonraki && r.sonraki !== `${ay}-01`) return "Hakediş aylar sırasıyla kesinleşir; önce aradaki ayı kesinleştir";
      if (!r?.bp) return "Başarı Puanı ayı henüz kesinleşmedi; ayın son günü herkes için kapanınca kesinleşir";
      return null;
    }
    // Kur 6 ondalıkla saklanır: hesap da saklanan kurla yapılsın (dışa aktarılan kur tutarları yeniden üretsin).
    const alti = (n: number) => Math.round(n * 1e6) / 1e6;
    const kurlar = (k: { kur_eur: number; kur_try: number }): Kurlar => ({ USD: 1, EUR: alti(k.kur_eur), TRY: alti(k.kur_try) });
    async function hesapla(w: Executor, ay: string, kur: Kurlar): Promise<Payout[]> {
      const kaynaklar = await payoutSources(w, ayinSonu(ay), null);
      const kisiler = await payoutPeople(w, [...new Set(kaynaklar.map((k) => k.employee_id))]);
      return buildPayouts(ay, kaynaklar, kisiler, kur);
    }

    // ───── Ödeme profilleri ─────
    app.get(
      "/payment-profiles",
      {
        schema: {
          tags: ["hakedis"],
          summary: "Ödeme profilleri (muhasebe ve İK)",
          description: "Etkin çalışanlar ve profili olan ayrılanlar; profil yoksa null.",
          security,
          response: { 200: PaymentProfilesResponse, ...errors },
        },
      },
      async (req) => {
        if (!goruntuler(req.authUser!)) throw new HttpError(403, YALNIZ_GORUR);
        const kisiler = await queryRows<{ id: string; crm_personel_id: string; ad_soyad: string | null; sehir: string | null; calisma_turu: CalismaTuru; aktif: boolean }>(db, sql`
          SELECT e.id, e.crm_personel_id, e.ad_soyad, e.sehir, e.calisma_turu, e.aktif FROM employees e
          WHERE e.imha_zamani IS NULL AND (e.aktif OR EXISTS (SELECT 1 FROM payment_profiles p WHERE p.employee_id = e.id))
          ORDER BY e.calisma_turu DESC, e.ad_soyad, e.crm_personel_id`);
        const profiller = new Map(
          (await queryRows<ProfilRow>(db, profilSelect(sql`p.employee_id = ANY(${sql.param(kisiler.map((k) => k.id))}::uuid[])`))).map((p) => [p.employee_id, toProfil(p)]),
        );
        return {
          kisiler: kisiler.map((k) => ({
            calisan: { employee_id: k.id, ad_soyad: k.ad_soyad, sehir: k.sehir },
            crm_personel_id: k.crm_personel_id,
            calisma_turu: k.calisma_turu,
            aktif: k.aktif,
            profil: profiller.get(k.id) ?? null,
          })),
        };
      },
    );

    app.put(
      "/payment-profiles/:employee_id",
      {
        schema: {
          tags: ["hakedis"],
          summary: "Ödeme profilini yaz (yalnızca muhasebe; kendi profilini düzenleyemez)",
          description: "Saatlik ücret ve belge türü yalnızca serbest uzmanda. Vergi kaydı doğrulanınca gün ve doğrulayan yazılır.",
          security,
          params: PaymentProfileParams,
          body: PaymentProfileUpdate,
          response: { 200: PaymentProfile, ...errors },
        },
      },
      async (req) => {
        const user = req.authUser!;
        if (!muhasebe(user)) throw new HttpError(403, YALNIZ_MUHASEBE);
        const id = req.params.employee_id;
        if (id === user.employeeId) throw new HttpError(403, "Kendi ödeme profilini düzenleyemezsin");
        const b = req.body;
        const [kisi] = await queryRows<{ calisma_turu: string }>(db, sql`SELECT calisma_turu FROM employees WHERE id = ${id} AND imha_zamani IS NULL`);
        if (!kisi) throw new HttpError(404, "Çalışan bulunamadı");
        if (kisi.calisma_turu === "TAM_ZAMANLI" && (b.saatlik_ucret !== null || b.belge_turu !== null)) {
          throw new HttpError(400, "Saatlik ücret ve belge türü serbest uzman içindir; tam zamanlının ödemesi bordrodan");
        }
        // Pazarlamacı komisyonunu faturalar (belge türü), saatle çalışmaz.
        if (kisi.calisma_turu === "PAZARLAMACI" && b.saatlik_ucret !== null) throw new HttpError(400, "Pazarlamacının saatlik ücreti olmaz; komisyon alır");
        if (b.belge_turu && !ULKE_BELGELERI[b.ulke].includes(b.belge_turu)) throw new HttpError(400, "Belge türü ülkeye uygun değil");
        const me = user.employeeId;
        await db.transaction(async (tx) => {
          await tx.execute(sql`
            INSERT INTO payment_profiles AS p (employee_id, ulke, para_birimi, saatlik_ucret, belge_turu, vergi_kaydi_tarihi, vergi_kaydi_dogrulayan, guncelleyen)
            VALUES (${id}, ${b.ulke}, ${b.para_birimi}, ${b.saatlik_ucret}, ${b.belge_turu},
                    ${b.vergi_kaydi_dogrulandi ? sql`current_date` : sql`NULL`}, ${b.vergi_kaydi_dogrulandi ? me : null}, ${me})
            ON CONFLICT (employee_id) DO UPDATE SET
              ulke = EXCLUDED.ulke, para_birimi = EXCLUDED.para_birimi, saatlik_ucret = EXCLUDED.saatlik_ucret,
              belge_turu = EXCLUDED.belge_turu,
              vergi_kaydi_tarihi = CASE WHEN ${b.vergi_kaydi_dogrulandi}::boolean THEN coalesce(p.vergi_kaydi_tarihi, current_date) END,
              vergi_kaydi_dogrulayan = CASE WHEN ${b.vergi_kaydi_dogrulandi}::boolean THEN coalesce(p.vergi_kaydi_dogrulayan, ${me}::uuid) END,
              guncelleyen = EXCLUDED.guncelleyen, guncelleme = now()`);
          await audit(tx, me, "ODEME_PROFILI", `employee:${id}`, {
            ulke: b.ulke, para_birimi: b.para_birimi, saatlik_ucret: b.saatlik_ucret, belge_turu: b.belge_turu, vergi_kaydi_dogrulandi: b.vergi_kaydi_dogrulandi,
          });
        });
        const [r] = await queryRows<ProfilRow>(db, profilSelect(sql`p.employee_id = ${id}`));
        return toProfil(r!);
      },
    );

    // ───── Kişinin hakedişi ─────
    app.get(
      "/me/payouts",
      {
        schema: {
          tags: ["hakedis"],
          summary: "Kişinin ödeme profili, kesinleşen hakedişleri (son 12 ay) ve henüz hakedişe girmemiş kalemleri",
          security,
          response: { 200: MyPayoutsResponse, ...errors },
        },
      },
      async (req) => {
        const user = req.authUser!;
        const me = user.employeeId;
        const [k] = await queryRows<{ calisma_turu: CalismaTuru }>(db, sql`SELECT calisma_turu FROM employees WHERE id = ${me}`);
        const [p] = await queryRows<ProfilRow>(db, profilSelect(sql`p.employee_id = ${me}`));
        const varsayilan: ParaBirimi = p?.para_birimi ?? "USD";
        const kalemler: PayoutLine[] = (await payoutSources(db, yerelTarih(new Date(), user.saatDilimi), me)).map((s) => ({
          kalem: s.kalem,
          kaynak_id: s.kaynak_id,
          gun: s.gun,
          aciklama: s.kalem === "KUPA" ? kupaAdi(s.aciklama) : s.aciklama,
          miktar: Number(s.miktar),
          birim_tutar: s.birim_tutar === null ? 0 : Number(s.birim_tutar),
          tutar: s.tutar === null ? 0 : Number(s.tutar),
          para_birimi: s.para_birimi ?? varsayilan,
          odeme_tutari: null,
        }));
        const toplam = new Map<ParaBirimi, number>();
        for (const x of kalemler) toplam.set(x.para_birimi, Math.round(((toplam.get(x.para_birimi) ?? 0) + x.tutar) * 100) / 100);
        return {
          calisma_turu: k?.calisma_turu ?? "TAM_ZAMANLI",
          profil: p ? toProfil(p) : null,
          bekleyen: { kalemler, toplamlar: [...toplam].map(([para_birimi, tutar]) => ({ para_birimi, tutar })) },
          hakedisler: await loadPayouts(db, sql`h.employee_id = ${me}`, 12),
        };
      },
    );

    // ───── Ay sonu ─────
    app.get(
      "/payouts/runs",
      {
        schema: {
          tags: ["hakedis"],
          summary: "Kesinleşen aylar ve toplamları (muhasebe ve İK)",
          security,
          response: { 200: PayoutRunsResponse, ...errors },
        },
      },
      async (req) => {
        const user = req.authUser!;
        if (!goruntuler(user)) throw new HttpError(403, YALNIZ_GORUR);
        const aylar = await loadRuns(db, sql`true`);
        const gecen = ayEkle(yerelTarih(new Date(), user.saatDilimi).slice(0, 7), -1);
        return { aylar, siradaki: aylar[0] ? [ayEkle(aylar[0].ay, 1), gecen].sort()[0]! : gecen };
      },
    );

    app.get(
      "/payouts/preview",
      {
        schema: {
          tags: ["hakedis"],
          summary: "Ayın hakedişini kesinleştirmeden hesapla (muhasebe)",
          security,
          querystring: PayoutPreviewQuery,
          response: { 200: PayoutPreviewResponse, ...errors },
        },
      },
      async (req) => {
        const user = req.authUser!;
        if (!muhasebe(user)) throw new HttpError(403, YALNIZ_MUHASEBE);
        const { ay } = req.query;
        const hakedisler = await hesapla(db, ay, kurlar(req.query));
        return { ay, hakedisler, toplamlar: totals(hakedisler), engel: await engel(db, ay, user) };
      },
    );

    app.post(
      "/payouts/runs",
      {
        schema: {
          tags: ["hakedis"],
          summary: "Ayın hakedişini kesinleştir (muhasebe); değişmez",
          description:
            "Ay bitmiş, Başarı Puanı ayı kesinleşmiş ve sonraki bir ay kesinleşmemiş olmalı. Ödenmemiş kalemler ayın son gününe kadar girer; " +
            "bekletilen serbest uzmanın kalemleri sonraki aya devreder. Serbest uzmana bildirim gider.",
          security,
          body: PayoutRunCreate,
          response: { 201: PayoutRunResponse, ...errors },
        },
      },
      async (req, reply) => {
        const user = req.authUser!;
        if (!muhasebe(user)) throw new HttpError(403, YALNIZ_MUHASEBE);
        const { ay } = req.body;
        const kur = kurlar(req.body);
        const hakedisler = await db.transaction(async (tx) => {
          // Aynı anda iki kesinleştirme olmasın. Tablo kilidi (LOCK TABLE) gtts_app'te yok: işlem süreli danışma kilidi.
          await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('hakedis-kesinlestir'))`);
          const neden = await engel(tx, ay, user);
          if (neden) throw new HttpError(409, neden);
          const liste = await hesapla(tx, ay, kur);
          await tx.execute(sql`
            INSERT INTO payout_runs (ay, kur_eur, kur_try, kesinlestiren_id) VALUES (${`${ay}-01`}, ${kur.EUR}, ${kur.TRY}, ${user.employeeId})`);
          for (const h of liste) {
            const [{ id }] = (await tx.execute(sql`
              INSERT INTO payouts (ay, employee_id, calisma_turu, odeme_turu, ulke, belge_turu, para_birimi, toplam, durum, bekletme_nedeni)
              VALUES (${`${ay}-01`}, ${h.calisan.employee_id}, ${h.calisma_turu}, ${h.odeme_turu}, ${h.ulke}, ${h.belge_turu}, ${h.para_birimi},
                      ${h.toplam}, ${h.durum}, ${h.bekletme_nedeni})
              RETURNING id`)).rows as [{ id: string }];
            h.id = id;
            const bekletildi = h.durum === "BEKLETILDI";
            for (const k of h.kalemler) {
              await tx.execute(sql`
                INSERT INTO payout_lines (payout_id, employee_id, kalem, kaynak_id, gun, aciklama, miktar, birim_tutar, tutar, para_birimi, odeme_tutari, bekletildi)
                VALUES (${id}, ${h.calisan.employee_id}, ${k.kalem}, ${k.kaynak_id}, ${k.gun}, ${k.aciklama}, ${k.miktar}, ${k.birim_tutar}, ${k.tutar},
                        ${k.para_birimi}, ${k.odeme_tutari}, ${bekletildi})`);
            }
          }
          await audit(tx, user.employeeId, "HAKEDIS_KESINLESTIR", `payout_run:${ay}`, { kur_eur: kur.EUR, kur_try: kur.TRY, toplamlar: totals(liste) });
          await bildir(tx, ay, liste.filter((h) => h.calisma_turu !== "TAM_ZAMANLI"));
          return liste;
        });
        const [run] = await loadRuns(db, sql`r.ay = ${`${ay}-01`}::date`);
        return reply.code(201).send({ run: run!, hakedisler });
      },
    );

    async function bildir(tx: Executor, ay: string, liste: Payout[]) {
      if (!liste.length) return;
      const tercih = await loadPreferences(tx, liste.map((h) => h.calisan.employee_id));
      for (const h of liste) {
        const t = tercih.get(h.calisan.employee_id);
        const en = t?.dil === "en";
        const L = ETIKET[en ? "en" : "tr"];
        const tutar = h.toplam.toLocaleString(en ? "en-US" : "tr-TR", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
        const metin =
          h.durum === "ODENECEK"
            ? en
              ? { baslik: `Your earnings are ready: ${ay}`, govde: `Total ${tutar} ${h.para_birimi}. Issue your ${h.belge_turu ? L.belge[h.belge_turu] : "invoice"} for this amount; the items are on the My earnings screen.` }
              : { baslik: `Hakedişin hazır: ${ay}`, govde: `Toplam ${tutar} ${h.para_birimi}. ${h.belge_turu ? L.belge[h.belge_turu] : "Belgeni"} bu tutarla düzenle; kalemler Hakedişim ekranında.` }
            : en
              ? { baslik: `Your earnings are on hold: ${ay}`, govde: `Reason: ${L.neden[h.bekletme_nedeni!]}. Contact accounting; the items carry over to next month.` }
              : { baslik: `Hakedişin bekletildi: ${ay}`, govde: `Neden: ${L.neden[h.bekletme_nedeni!]}. Muhasebeyle görüş; kalemlerin sonraki aya devreder.` };
        await tx.execute(sql`
          INSERT INTO notifications (alici_id, tur, anahtar, baslik, govde, baglanti)
          VALUES (${h.calisan.employee_id}, 'HAKEDIS', ${`hakedis:${ay}`}, ${metin.baslik.slice(0, 200)}, ${metin.govde.slice(0, 1000)},
                  ${JSON.stringify({ ekran: "hakedisim", ay })}::jsonb)
          ON CONFLICT (alici_id, anahtar) DO NOTHING`);
      }
    }

    app.get(
      "/payouts/runs/:ay",
      {
        schema: {
          tags: ["hakedis"],
          summary: "Kesinleşen ayın hakedişleri, kalemleriyle (muhasebe ve İK)",
          security,
          params: PayoutRunParams,
          response: { 200: PayoutRunResponse, ...errors },
        },
      },
      async (req) => {
        if (!goruntuler(req.authUser!)) throw new HttpError(403, YALNIZ_GORUR);
        const ay = `${req.params.ay}-01`;
        const [run] = await loadRuns(db, sql`r.ay = ${ay}::date`);
        if (!run) throw new HttpError(404, "Bu ayın hakedişi kesinleşmedi");
        const hakedisler = (await loadPayouts(db, sql`h.ay = ${ay}::date`, 100000)).map(({ kur_eur: _e, kur_try: _t, ...h }) => h);
        return { run, hakedisler };
      },
    );

    app.get(
      "/payouts/runs/:ay/export",
      {
        schema: {
          tags: ["hakedis"],
          summary: "Muhasebe aktarımı: bütün kalemler ya da toplu ödeme listesi (CSV ya da Excel; muhasebe)",
          description: "TOPLU_ODEME yalnızca ödenecek serbest uzmanları içerir (bekletilen ve bordroya gidenler girmez).",
          security,
          params: PayoutRunParams,
          querystring: PayoutExportQuery,
          response: { 200: z.string(), ...errors },
        },
      },
      async (req, reply) => {
        const user = req.authUser!;
        if (!muhasebe(user)) throw new HttpError(403, YALNIZ_MUHASEBE);
        const { ay } = req.params;
        const { tur, format } = req.query;
        const [run] = await loadRuns(db, sql`r.ay = ${`${ay}-01`}::date`);
        if (!run) throw new HttpError(404, "Bu ayın hakedişi kesinleşmedi");
        const hakedisler = await loadPayouts(db, sql`h.ay = ${`${ay}-01`}::date`, 100000);
        const tercih = (await loadPreferences(db, [user.employeeId])).get(user.employeeId) ?? { dil: "tr" as const, bolge: "tr-TR" as const };
        const sayfa = exportSheet(ay, hakedisler, tur, tercih.dil);
        await audit(db, user.employeeId, "HAKEDIS_AKTARIMI", `payout_run:${ay}`, { tur, format, satir: sayfa.satirlar.length });
        const kok = `hakedis-${ay}${tur === "TOPLU_ODEME" ? "-toplu-odeme" : ""}`;
        if (format === "xlsx") {
          return reply.type(XLSX_TURU).header("content-disposition", `attachment; filename="${kok}.xlsx"`).send(xlsx([sayfa]) as unknown as string);
        }
        return reply
          .type("text/csv; charset=utf-8")
          .header("content-disposition", `attachment; filename="${kok}.csv"`)
          .serializer((p: unknown) => p as string)
          .send(csv(sayfa, tercih.bolge));
      },
    );
  };
