/**
 * Birimlere harcanan zaman. Şartname v2 → CRM ekranları ("Birimlere harcanan zaman"), Görünürlük
 * kuralları ("Müşteri raporları da hiyerarşiye bağlıdır").
 *
 * Kaynak kapanmış günlerin zaman aralıklarıdır (`time_entries`); süren gün yer almaz. Mola dışındaki
 * her aralık sayılır (net çalışma). Her aralık, yazıldığı tarihte çalışanın üye olduğu birime aittir
 * (`time_entries.unit_id`): bir çalışan ekip değiştirdiğinde geçmiş süre eski birimde kalır. Rapor
 * yalnızca izleyenin yönettiği (ya da vekili olduğu) birimler ve onların alt birimlerinden gelen
 * süreyi toplar; şirket toplamını kök birimi yöneten genel müdür görür.
 *
 * Kırılımlar:
 * - müşteri: görevin CRM müşterisi; toplantıda toplantının etiketi; saha aralığında (göreve
 *   dağıtılmamışsa) onaylı saha gününün müşterisi.
 * - proje: görevin ya da toplantının projesi.
 * - iş türü: görevin iş türü.
 * - departman: aralığın birimi DEPARTMAN türündeyse kendisi, ekipse bağlı olduğu departman.
 * Bunlardan hiçbiri belirtilmemiş süre `anahtar: null` satırında toplanır.
 */
import { sql, type SQL } from "drizzle-orm";
import type { CustomerTimeResponse, Preferences, TimeByQuery, TimeByResponse } from "@gtts/api";
import { queryRows, type Db } from "../db/client.js";
import { addDays } from "../compute/tz.js";
import type { Sayfa } from "./xlsx.js";
import { HttpError } from "../http-error.js";

/** Aralık bu kadar günü aşmıyorsa eğilim haftalık, aşıyorsa aylık. */
export const WEEKLY_TREND_MAX_DAYS = 62;
export const TIME_BY_MAX_DAYS = 366;

/** İzleyenin yönettiği birimler (vekaletler dahil) ve tüm alt birimleri. */
export async function managedUnits(db: Db, employeeId: string): Promise<string[]> {
  const rows = await queryRows<{ id: string }>(
    db,
    sql`WITH RECURSIVE
        yetki AS (
            SELECT ${employeeId}::uuid AS id
            UNION
            SELECT veren_id FROM delegations WHERE vekil_id = ${employeeId}::uuid AND baslangic <= now() AND bitis > now() AND iptal_zamani IS NULL
        ),
        yonetilen AS (
            SELECT id FROM (
                SELECT u.id FROM org_units u WHERE u.yonetici_id IN (SELECT id FROM yetki)
                UNION ALL SELECT k FROM gtts_yonettigi_kok(${employeeId}::uuid) k
            ) tepe
            UNION
            SELECT c.id FROM org_units c JOIN yonetilen y ON c.ust_birim_id = y.id
        )
        SELECT id FROM yonetilen`,
  );
  return rows.map((r) => r.id);
}

/** Birimin kendisi ve alt birimleri. */
export async function subtree(db: Db, unitId: string): Promise<string[]> {
  const rows = await queryRows<{ id: string }>(
    db,
    sql`WITH RECURSIVE alt AS (
            SELECT id FROM org_units WHERE id = ${unitId}::uuid
            UNION
            SELECT c.id FROM org_units c JOIN alt a ON c.ust_birim_id = a.id
        )
        SELECT id FROM alt`,
  );
  return rows.map((r) => r.id);
}

/** Birimlerin kendileri ve bütün alt birimleri. */
export async function subtrees(db: Db, unitIds: string[]): Promise<string[]> {
  const rows = await queryRows<{ id: string }>(
    db,
    sql`WITH RECURSIVE alt AS (
            SELECT id FROM org_units WHERE id = ANY(ARRAY[${sql.join(unitIds.map((u) => sql`${u}::uuid`).concat(sql`NULL::uuid`), sql`, `)}])
            UNION
            SELECT c.id FROM org_units c JOIN alt a ON c.ust_birim_id = a.id
        )
        SELECT id::text FROM alt`,
  );
  return rows.map((r) => r.id);
}

/** Rapor tarih aralığı denetimi: başlangıç bitişten sonra olamaz, en fazla `TIME_BY_MAX_DAYS` gün. */
export function checkRange(from: string, to: string): void {
  if (from > to) throw new HttpError(400, "Başlangıç tarihi bitişten sonra olamaz");
  if ((Date.parse(to) - Date.parse(from)) / 86_400_000 + 1 > TIME_BY_MAX_DAYS) {
    throw new HttpError(400, `Tarih aralığı en fazla ${TIME_BY_MAX_DAYS} gün olabilir`);
  }
}

/** `from`–`to` aralığındaki dönem başlangıçları (hafta: Pazartesi; ay: ayın 1'i). */
export function periods(from: string, to: string, donem: "hafta" | "ay"): string[] {
  const out: string[] = [];
  if (donem === "ay") {
    for (let d = `${from.slice(0, 7)}-01`; d <= to; d = addDays(`${d.slice(0, 8)}28`, 4).slice(0, 8) + "01") out.push(d);
    return out;
  }
  const gun = new Date(`${from}T00:00:00Z`).getUTCDay(); // 0 = Pazar
  for (let d = addDays(from, -((gun + 6) % 7)); d <= to; d = addDays(d, 7)) out.push(d);
  return out;
}

/**
 * Kapsamdaki birimlerin mola dışı zaman aralıkları, etiketleriyle: (employee_id, is_gunu, task_id, kategori,
 * unit_id, sn, musteri, proje, is_turu, departman). `from`/`to` verilmezse tarih süzgeci yoktur.
 */
export function entries(kapsam: string[], from: string | null, to: string | null): SQL {
  const birimler = sql`ARRAY[${sql.join(kapsam.length ? kapsam.map((u) => sql`${u}::uuid`) : [sql`NULL::uuid`], sql`, `)}]`;
  return sql`(
    WITH RECURSIVE
    bolum AS (
        SELECT id AS unit_id, id AS departman_id, tur, ust_birim_id FROM org_units
        UNION ALL
        SELECT b.unit_id, u.id, u.tur, u.ust_birim_id FROM bolum b JOIN org_units u ON u.id = b.ust_birim_id
        WHERE b.tur = 'EKIP'
    ),
    departman AS (
        -- Ekip → bağlı olduğu departman; departmanı olmayan ekip (doğrudan şirkete bağlı) → kendisi;
        -- departman ya da şirket düzeyi → kendisi.
        SELECT DISTINCT ON (unit_id) unit_id, departman_id FROM bolum
        ORDER BY unit_id, (tur = 'SIRKET' AND departman_id <> unit_id), (tur = 'EKIP')
    )
    SELECT te.employee_id, te.is_gunu, te.task_id, te.kategori, te.unit_id,
           EXTRACT(EPOCH FROM te.bitis - te.baslangic)::int AS sn,
           COALESCE(t.crm_musteri_id, ce.crm_musteri_id, fd.crm_musteri_id) AS musteri,
           COALESCE(t.proje_id, ce.proje_id)::text AS proje,
           t.is_turu,
           b.departman_id::text AS departman
    FROM time_entries te
    LEFT JOIN tasks t ON t.id = te.task_id
    LEFT JOIN calendar_events ce ON ce.id = te.calendar_event_id
    LEFT JOIN departman b ON b.unit_id = te.unit_id
    LEFT JOIN LATERAL (
        SELECT f.crm_musteri_id FROM field_days f
        WHERE f.employee_id = te.employee_id AND f.durum = 'ONAYLANDI'
          AND COALESCE(f.gerceklesen, f.planlanan) && tstzrange(te.baslangic, te.bitis)
        ORDER BY lower(COALESCE(f.gerceklesen, f.planlanan)) LIMIT 1
    ) fd ON te.kategori = 'SAHA'
    WHERE te.unit_id = ANY(${birimler})
      AND (${from}::date IS NULL OR te.is_gunu >= ${from}::date)
      AND (${to}::date IS NULL OR te.is_gunu <= ${to}::date)
      AND te.kategori <> 'MOLA'
  )`;
}

/**
 * Rapor. Yetki ve `birim` denetimi çağıranındır: `kapsam` izleyenin görebildiği birimlerdir.
 * Uygulama rolüyle okunur (görev, toplantı ve saha etiketleri çalışanlar arası birleştirilir);
 * birim süzgeci sorgunun kendisindedir.
 */
export async function timeBy(db: Db, q: Pick<TimeByQuery, "boyut" | "from" | "to">, kapsam: string[]): Promise<TimeByResponse> {
  const gunSayisi = Math.round((Date.parse(q.to) - Date.parse(q.from)) / 86_400_000) + 1;
  const donem = gunSayisi <= WEEKLY_TREND_MAX_DAYS ? "hafta" : "ay";
  const donemler = periods(q.from, q.to, donem);
  const anahtar = { musteri: sql`g.musteri`, proje: sql`g.proje`, is_turu: sql`g.is_turu`, departman: sql`g.departman` }[q.boyut];
  const rows = await queryRows<{ anahtar: string | null; donem: string; employee_id: string; sn: number }>(
    db,
    sql`SELECT ${anahtar} AS anahtar,
               to_char(date_trunc(${donem === "hafta" ? "week" : "month"}::text, g.is_gunu), 'YYYY-MM-DD') AS donem,
               g.employee_id, SUM(g.sn)::int AS sn
        FROM ${entries(kapsam, q.from, q.to)} g
        GROUP BY 1, 2, 3`,
  );

  const idx = new Map(donemler.map((d, i) => [d, i]));
  const satirlar = new Map<string | null, { sure: number; kisiler: Set<string>; seri: number[] }>();
  const herkes = new Set<string>();
  let toplam = 0;
  for (const r of rows) {
    let s = satirlar.get(r.anahtar);
    if (!s) satirlar.set(r.anahtar, (s = { sure: 0, kisiler: new Set(), seri: donemler.map(() => 0) }));
    s.sure += r.sn;
    s.kisiler.add(r.employee_id);
    const i = idx.get(r.donem) ?? 0;
    s.seri[i] = (s.seri[i] ?? 0) + r.sn;
    herkes.add(r.employee_id);
    toplam += r.sn;
  }

  const adlar = new Map<string, string>();
  const kimlikler = [...satirlar.keys()].filter((k): k is string => k !== null);
  if (kimlikler.length && (q.boyut === "proje" || q.boyut === "departman")) {
    const tablo = q.boyut === "proje" ? sql`projects` : sql`org_units`;
    const r = await queryRows<{ id: string; ad: string }>(
      db,
      sql`SELECT id::text, ad FROM ${tablo} WHERE id = ANY(ARRAY[${sql.join(kimlikler.map((k) => sql`${k}::uuid`), sql`, `)}])`,
    );
    for (const x of r) adlar.set(x.id, x.ad);
  }

  return {
    boyut: q.boyut,
    from: q.from,
    to: q.to,
    donem,
    donemler,
    toplam_sn: toplam,
    kisi_sayisi: herkes.size,
    satirlar: [...satirlar.entries()]
      .map(([k, s]) => ({ anahtar: k, ad: k === null ? null : (adlar.get(k) ?? null), sure_sn: s.sure, kisi_sayisi: s.kisiler.size, seri: s.seri }))
      // En çok süre alan önce; belirtilmemiş süre en sonda.
      .sort((a, b) => (a.anahtar === null ? 1 : 0) - (b.anahtar === null ? 1 : 0) || b.sure_sn - a.sure_sn || (a.anahtar ?? "").localeCompare(b.anahtar ?? "")),
  };
}

/** İzleyenin görebileceği kapsam; `birim` verilmişse onun alt ağacı (yönetilen birimlerden biri olmalı). */
export async function timeByScope(db: Db, employeeId: string, birim: string | undefined): Promise<string[] | "yonetici-degil" | "birim-disinda"> {
  const yonetilen = await managedUnits(db, employeeId);
  if (!yonetilen.length) return "yonetici-degil";
  if (!birim) return yonetilen;
  if (!yonetilen.includes(birim)) return "birim-disinda";
  return subtree(db, birim);
}

const METIN = {
  tr: {
    boyut: { musteri: "Müşteri", proje: "Proje", departman: "Departman", is_turu: "İş türü" },
    belirtilmemis: "Belirtilmemiş",
    saat: "Toplam (sa)",
    kisi: "Kişi",
    pay: "Pay (%)",
    hafta: "Hafta",
    ay: "Ay",
    is_turu: { GELISTIRME: "Geliştirme", DESTEK: "Destek", SATIS: "Satış", YONETIM: "Yönetim", EGITIM: "Eğitim" },
  },
  en: {
    boyut: { musteri: "Customer", proje: "Project", departman: "Department", is_turu: "Work type" },
    belirtilmemis: "Unspecified",
    saat: "Total (h)",
    kisi: "People",
    pay: "Share (%)",
    hafta: "Week",
    ay: "Month",
    is_turu: { GELISTIRME: "Development", DESTEK: "Support", SATIS: "Sales", YONETIM: "Management", EGITIM: "Training" },
  },
} as const;

/** Tablo: satır başına kırılım, toplam saat, kişi sayısı, pay ve dönem başına saat. */
export function timeBySheet(r: TimeByResponse, dil: Preferences["dil"]): Sayfa {
  const m = METIN[dil];
  const saat = (sn: number) => Math.round((sn / 3600) * 100) / 100;
  const ad = (k: string | null, a: string | null) =>
    k === null ? m.belirtilmemis : r.boyut === "is_turu" ? (m.is_turu[k as keyof typeof m.is_turu] ?? k) : (a ?? k);
  return {
    ad: m.boyut[r.boyut],
    basliklar: [m.boyut[r.boyut], m.saat, m.kisi, m.pay, ...r.donemler.map((d) => `${m[r.donem]} ${d}`)],
    bicimler: [null, "iki", "tam", "bir", ...r.donemler.map(() => "iki" as const)],
    satirlar: r.satirlar.map((s) => [
      ad(s.anahtar, s.ad),
      saat(s.sure_sn),
      s.kisi_sayisi,
      r.toplam_sn ? Math.round((s.sure_sn / r.toplam_sn) * 1000) / 10 : 0,
      ...s.seri.map(saat),
    ]),
  };
}

/** Kapsamın kök birimi (üst birimi olmayan) içerip içermediği: şirket genelini görür. */
export async function companyWide(db: Db, kapsam: string[]): Promise<boolean> {
  if (!kapsam.length) return false;
  const [r] = await queryRows<{ var: boolean }>(
    db,
    sql`SELECT EXISTS (SELECT 1 FROM org_units WHERE ust_birim_id IS NULL
                       AND id = ANY(ARRAY[${sql.join(kapsam.map((u) => sql`${u}::uuid`), sql`, `)}])) AS var`,
  );
  return r?.var ?? false;
}

/**
 * Müşteri kartı: bu ay ve toplamda harcanan süre, en çok zaman alan görevler, saha ziyaretleri.
 * Süreler `entries` ile aynı kurallarla, kapsamdaki birimlerden; saha ziyaretleri, ziyaret günü
 * kapsamdaki bir birimin üyesi olan çalışanlardan.
 */
export async function customerTime(db: Db, musteri: string, kapsam: string[], ay: string): Promise<CustomerTimeResponse> {
  const kaynak = entries(kapsam, null, null);
  const ilk = `${ay}-01`;
  const [ozet] = await queryRows<{ toplam: number; bu_ay: number; kisi: number; ilk: string | null; son: string | null; gorevsiz: number }>(
    db,
    sql`SELECT COALESCE(SUM(g.sn), 0)::int AS toplam,
               COALESCE(SUM(g.sn) FILTER (WHERE g.is_gunu >= ${ilk}::date AND g.is_gunu < (${ilk}::date + interval '1 month')), 0)::int AS bu_ay,
               COUNT(DISTINCT g.employee_id)::int AS kisi,
               to_char(MIN(g.is_gunu), 'YYYY-MM-DD') AS ilk, to_char(MAX(g.is_gunu), 'YYYY-MM-DD') AS son,
               COALESCE(SUM(g.sn) FILTER (WHERE g.task_id IS NULL), 0)::int AS gorevsiz
        FROM ${kaynak} g WHERE g.musteri = ${musteri}`,
  );
  const gorevler = await queryRows<{ task_id: string; baslik: string; durum: "ACIK" | "TAMAMLANDI" | "IPTAL"; atanan_id: string; ad_soyad: string | null; sure: number; bu_ay: number }>(
    db,
    sql`SELECT t.id AS task_id, t.baslik, t.durum, t.atanan_id, e.ad_soyad, x.sure, x.bu_ay
        FROM (SELECT g.task_id, SUM(g.sn)::int AS sure,
                     COALESCE(SUM(g.sn) FILTER (WHERE g.is_gunu >= ${ilk}::date AND g.is_gunu < (${ilk}::date + interval '1 month')), 0)::int AS bu_ay
              FROM ${kaynak} g WHERE g.musteri = ${musteri} AND g.task_id IS NOT NULL
              GROUP BY g.task_id) x
        JOIN tasks t ON t.id = x.task_id
        JOIN employees e ON e.id = t.atanan_id
        ORDER BY x.sure DESC, t.baslik
        LIMIT 10`,
  );
  const birimler = sql`ARRAY[${sql.join(kapsam.length ? kapsam.map((u) => sql`${u}::uuid`) : [sql`NULL::uuid`], sql`, `)}]`;
  const ziyaretler = await queryRows<{ id: string; employee_id: string; ad_soyad: string | null; baslangic: Date; bitis: Date; gerceklesti: boolean; not_metni: string | null }>(
    db,
    sql`SELECT f.id, f.employee_id, e.ad_soyad, lower(r) AS baslangic, upper(r) AS bitis, f.gerceklesen IS NOT NULL AS gerceklesti, f.not_metni
        FROM field_days f
        JOIN employees e ON e.id = f.employee_id
        CROSS JOIN LATERAL (SELECT COALESCE(f.gerceklesen, f.planlanan) AS r) z
        WHERE f.crm_musteri_id = ${musteri} AND f.durum = 'ONAYLANDI'
          AND EXISTS (SELECT 1 FROM unit_memberships m
                      WHERE m.employee_id = f.employee_id AND m.unit_id = ANY(${birimler})
                        AND m.baslangic <= (lower(r) AT TIME ZONE e.saat_dilimi)::date
                        AND (m.bitis IS NULL OR m.bitis > (lower(r) AT TIME ZONE e.saat_dilimi)::date))
        ORDER BY lower(r) DESC
        LIMIT 20`,
  );
  return {
    musteri,
    sirket_geneli: await companyWide(db, kapsam),
    ay,
    bu_ay_sn: ozet?.bu_ay ?? 0,
    toplam_sn: ozet?.toplam ?? 0,
    kisi_sayisi: ozet?.kisi ?? 0,
    ilk_tarih: ozet?.ilk ?? null,
    son_tarih: ozet?.son ?? null,
    gorevler: gorevler.map((g) => ({
      task_id: g.task_id, baslik: g.baslik, durum: g.durum, atanan: { employee_id: g.atanan_id, ad_soyad: g.ad_soyad }, sure_sn: g.sure, bu_ay_sn: g.bu_ay,
    })),
    gorevsiz_sn: ozet?.gorevsiz ?? 0,
    saha_ziyaretleri: ziyaretler.map((z) => ({ ...z, baslangic: new Date(z.baslangic).toISOString(), bitis: new Date(z.bitis).toISOString() })),
  };
}
