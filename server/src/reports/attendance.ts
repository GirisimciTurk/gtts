/**
 * Dış sistemlere mesai ve izin raporları. Kaynak kapanmış günlerin özetleridir (`daily_summaries`);
 * her gün, o tarihte çalışanın üyesi olduğu birime yazılır. Mesai raporu açıklanmamış süreyi,
 * mola ve toplantı ayrıntısını içermez (İK kapsamı: yalnızca mesai saatleri). İzin raporu izin türünü
 * vermez: raporlu gün de "izinli" sayılır, ikisi de iş günüyle (hafta tatili ve resmi tatil sayılmaz, arife
 * yarım gün).
 */
import { sql } from "drizzle-orm";
import type { LeaveReport, Preferences, WorkHoursReport } from "@gtts/api";
import { queryRows, type Db } from "../db/client.js";
import type { Sayfa } from "./xlsx.js";
import { halfDayHolidaySql, holidaySql } from "../compute/holidays.js";

type Row = {
  employee_id: string; crm_personel_id: string; ad_soyad: string | null; unit_id: string; unit_ad: string; son_gun: string;
  calisilan_gun: number; net: number; beklenen: number; tatil: number; izinli: number;
};

/**
 * Tam gün izin ya da rapor gününün izinli gün payı: resmi tatilde 0 (rapor tatile denk gelince gün RAPORLU
 * kalır; olağan izin orada TATIL'dir), arifede 0,5, yoksa 1. Rapor olağan izinden ayırt edilmesin.
 */
const izinGunuSql = sql`CASE WHEN ${holidaySql(sql`s.is_gunu`, "e", "TAM")} THEN 0
                             WHEN ${halfDayHolidaySql(sql`s.is_gunu`, "e")} THEN 0.5 ELSE 1 END`;

async function rows(db: Db, from: string, to: string, kapsam: string[]): Promise<Row[]> {
  const birimler = sql`ARRAY[${sql.join(kapsam.map((u) => sql`${u}::uuid`).concat(sql`NULL::uuid`), sql`, `)}]`;
  return queryRows<Row>(
    db,
    sql`SELECT s.employee_id, e.crm_personel_id, e.ad_soyad, m.unit_id::text, u.ad AS unit_ad,
               to_char(MAX(s.is_gunu), 'YYYY-MM-DD') AS son_gun,
               COUNT(*) FILTER (WHERE s.gelis IS NOT NULL)::int AS calisilan_gun,
               COALESCE(SUM(s.net_calisma_sn), 0)::int AS net,
               COALESCE(SUM(s.beklenen_sn), 0)::int AS beklenen,
               COALESCE(SUM(s.tatil_calismasi_sn), 0)::int AS tatil,
               COALESCE(SUM(CASE WHEN s.gun_durumu IN ('IZIN', 'RAPORLU') THEN ${izinGunuSql}
                                 WHEN s.gun_durumu = 'YARIM_GUN_IZIN' THEN 0.5 ELSE 0 END), 0)::float AS izinli
        FROM daily_summaries s
        JOIN employees e ON e.id = s.employee_id
        JOIN unit_memberships m ON m.employee_id = s.employee_id AND m.baslangic <= s.is_gunu AND (m.bitis IS NULL OR m.bitis > s.is_gunu)
        JOIN org_units u ON u.id = m.unit_id
        WHERE m.unit_id = ANY(${birimler}) AND s.is_gunu BETWEEN ${from}::date AND ${to}::date
        GROUP BY 1, 2, 3, 4, 5
        ORDER BY e.ad_soyad NULLS LAST, e.crm_personel_id`,
  );
}

/** Kişi satırlarını kişi başına birleştirir (birim: aralıktaki son günün birimi). */
function people<T>(rs: Row[], deger: (r: Row) => T, topla: (a: T, b: T) => T) {
  const m = new Map<string, { r: Row; v: T }>();
  for (const r of rs) {
    const o = m.get(r.employee_id);
    if (!o) m.set(r.employee_id, { r, v: deger(r) });
    else m.set(r.employee_id, { r: r.son_gun > o.r.son_gun ? r : o.r, v: topla(o.v, deger(r)) });
  }
  return [...m.values()].map(({ r, v }) => ({ employee_id: r.employee_id, crm_personel_id: r.crm_personel_id, ad_soyad: r.ad_soyad, birim_id: r.unit_id, ...v }));
}

function units<T>(rs: Row[], deger: (r: Row) => T, topla: (a: T, b: T) => T) {
  const m = new Map<string, { ad: string; kisiler: Set<string>; v: T }>();
  for (const r of rs) {
    const o = m.get(r.unit_id);
    if (!o) m.set(r.unit_id, { ad: r.unit_ad, kisiler: new Set([r.employee_id]), v: deger(r) });
    else {
      o.kisiler.add(r.employee_id);
      o.v = topla(o.v, deger(r));
    }
  }
  return [...m.entries()].map(([id, o]) => ({ id, ad: o.ad, kisi_sayisi: o.kisiler.size, v: o.v })).sort((a, b) => a.ad.localeCompare(b.ad, "tr"));
}

type Is = { calisilan_gun: number; net_calisma_sn: number; beklenen_sn: number; tatil_calismasi_sn: number };
const is = (r: Row): Is => ({ calisilan_gun: r.calisilan_gun, net_calisma_sn: r.net, beklenen_sn: r.beklenen, tatil_calismasi_sn: r.tatil });
const isTopla = (a: Is, b: Is): Is => ({
  calisilan_gun: a.calisilan_gun + b.calisilan_gun, net_calisma_sn: a.net_calisma_sn + b.net_calisma_sn,
  beklenen_sn: a.beklenen_sn + b.beklenen_sn, tatil_calismasi_sn: a.tatil_calismasi_sn + b.tatil_calismasi_sn,
});

export async function workHours(db: Db, from: string, to: string, kapsam: string[], kisiBazinda: boolean): Promise<WorkHoursReport> {
  const rs = await rows(db, from, to, kapsam);
  return {
    from,
    to,
    birimler: units(rs, is, isTopla).map(({ v, ...u }) => ({ ...u, ...v })),
    kisiler: kisiBazinda ? people(rs, is, isTopla) : [],
    toplam: { kisi_sayisi: new Set(rs.map((r) => r.employee_id)).size, ...rs.map(is).reduce(isTopla, { calisilan_gun: 0, net_calisma_sn: 0, beklenen_sn: 0, tatil_calismasi_sn: 0 }) },
  };
}

export async function leaveReport(db: Db, from: string, to: string, kapsam: string[], kisiBazinda: boolean): Promise<LeaveReport> {
  const rs = await rows(db, from, to, kapsam);
  const izinliler = (liste: Row[]) => new Set(liste.filter((r) => r.izinli > 0).map((r) => r.employee_id)).size;
  return {
    from,
    to,
    birimler: units(rs, (r) => ({ izinli_gun: r.izinli }), (a, b) => ({ izinli_gun: a.izinli_gun + b.izinli_gun })).map(({ v, ...u }) => ({
      ...u, izinli_kisi: izinliler(rs.filter((r) => r.unit_id === u.id)), izinli_gun: v.izinli_gun,
    })),
    kisiler: kisiBazinda ? people(rs, (r) => ({ izinli_gun: r.izinli }), (a, b) => ({ izinli_gun: a.izinli_gun + b.izinli_gun })) : [],
    toplam: { kisi_sayisi: new Set(rs.map((r) => r.employee_id)).size, izinli_kisi: izinliler(rs), izinli_gun: rs.reduce((t, r) => t + r.izinli, 0) },
  };
}

const METIN = {
  tr: { birim: "Birim", kisi: "Kişi", sicil: "Sicil", ad: "Ad soyad", gun: "Çalışılan gün", net: "Net çalışma (sa)", beklenen: "Beklenen (sa)",
    tatil: "Tatilde çalışma (sa)", izinliKisi: "İzinli kişi", izinliGun: "İzinli gün", birimler: "Birimler", kisiler: "Kişiler" },
  en: { birim: "Unit", kisi: "People", sicil: "Employee ID", ad: "Name", gun: "Days worked", net: "Net work (h)", beklenen: "Expected (h)",
    tatil: "Holiday work (h)", izinliKisi: "People on leave", izinliGun: "Leave days", birimler: "Units", kisiler: "People" },
} as const;

const saat = (sn: number) => Math.round((sn / 3600) * 100) / 100;

/** Mesai tablosu: kişi bazında veri varsa kişiler, yoksa birimler. */
export function workHoursSheet(r: WorkHoursReport, dil: Preferences["dil"]): Sayfa {
  const m = METIN[dil];
  const birimAd = new Map(r.birimler.map((b) => [b.id, b.ad]));
  if (r.kisiler.length) {
    return {
      ad: m.kisiler,
      basliklar: [m.sicil, m.ad, m.birim, m.gun, m.net, m.beklenen, m.tatil],
      bicimler: [null, null, null, "tam", "iki", "iki", "iki"],
      satirlar: r.kisiler.map((k) => [k.crm_personel_id, k.ad_soyad, birimAd.get(k.birim_id) ?? null, k.calisilan_gun, saat(k.net_calisma_sn), saat(k.beklenen_sn), saat(k.tatil_calismasi_sn)]),
    };
  }
  return {
    ad: m.birimler,
    basliklar: [m.birim, m.kisi, m.gun, m.net, m.beklenen, m.tatil],
    bicimler: [null, "tam", "tam", "iki", "iki", "iki"],
    satirlar: r.birimler.map((b) => [b.ad, b.kisi_sayisi, b.calisilan_gun, saat(b.net_calisma_sn), saat(b.beklenen_sn), saat(b.tatil_calismasi_sn)]),
  };
}

export function leaveSheet(r: LeaveReport, dil: Preferences["dil"]): Sayfa {
  const m = METIN[dil];
  const birimAd = new Map(r.birimler.map((b) => [b.id, b.ad]));
  if (r.kisiler.length) {
    return {
      ad: m.kisiler,
      basliklar: [m.sicil, m.ad, m.birim, m.izinliGun],
      bicimler: [null, null, null, "bir"],
      satirlar: r.kisiler.map((k) => [k.crm_personel_id, k.ad_soyad, birimAd.get(k.birim_id) ?? null, k.izinli_gun]),
    };
  }
  return {
    ad: m.birimler,
    basliklar: [m.birim, m.kisi, m.izinliKisi, m.izinliGun],
    bicimler: [null, "tam", "tam", "bir"],
    satirlar: r.birimler.map((b) => [b.ad, b.kisi_sayisi, b.izinli_kisi, b.izinli_gun]),
  };
}
