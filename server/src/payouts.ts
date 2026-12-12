/**
 * Hakediş hesabı (SynergyHub 6. aşama, 0052_hakedis.sql). Kaynaklar (kesim gününe kadar, daha önce ödenmemiş):
 * onaylanan beyan saati, Başarı Puanı defterindeki tamamlanan kart ve kupa kalemleri, teslimi onaylanan Açık Görev
 * ilanı, Başarı Puanı ödülü, dış pazarlamacının tahsilattan doğan komisyonu (0058). Kalemler kişi başına hakedişe toplanır; ödeme para birimine ayın kuruyla çevrilir.
 */
import { sql, type SQL } from "drizzle-orm";
import { KUPA_PUANI_USD, SP_PRIMI_USD, type Payout, type PayoutLine } from "@gtts/api";
import type { Db } from "./db/client.js";

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
export type Executor = Pick<Db, "execute"> | Pick<Tx, "execute">;
export type ParaBirimi = "USD" | "EUR" | "TRY";
/** 1 USD karşılığı. */
export type Kurlar = Record<ParaBirimi, number>;

const KUPA_ADI: Record<string, string> = {
  SORUN_COZME: "Sorun Çözme Kupası",
  INOVASYON: "İnovasyon Kupası",
  KRIZ: "Kriz Kurtarma Kupası",
  BILGELIK: "Bilgelik Kupası",
  MERAK: "Merak Kupası",
  SINERJI: "Sinerji Kupası",
  ACIK_GOREV: "Açık Görev Kupası",
};

export interface KaynakRow {
  employee_id: string;
  /** Kalemin ait olduğu çalışma türü: kişinin türü sonradan değişse de kalem kazanıldığı türle ödenir. */
  tur: "TAM_ZAMANLI" | "SERBEST" | "PAZARLAMACI";
  kalem: PayoutLine["kalem"];
  kaynak_id: string;
  gun: string;
  aciklama: string;
  miktar: string;
  birim_tutar: string | null;
  tutar: string | null;
  para_birimi: ParaBirimi | null;
}

/** Kesim gününe kadar ödenmemiş kalemler (kişi verilirse yalnızca onun). */
export async function payoutSources(db: Executor, kesim: string, kisi: string | null): Promise<KaynakRow[]> {
  const k = kisi ? sql`AND x.employee_id = ${kisi}` : sql``;
  const q: SQL = sql`
    SELECT x.employee_id, x.tur, x.kalem, x.kaynak_id, x.gun::text AS gun, x.aciklama, x.miktar::text AS miktar,
           x.birim_tutar::text AS birim_tutar, x.tutar::text AS tutar, x.para_birimi
    FROM (
      SELECT d.employee_id, 'SERBEST'::text AS tur, 'SAAT'::text AS kalem, d.id AS kaynak_id, (d.karar_zamani AT TIME ZONE e.saat_dilimi)::date AS gun,
             t.baslik || ' · ' || d.hafta::text || ' haftası' AS aciklama, round(d.dakika / 60.0, 2) AS miktar,
             p.saatlik_ucret AS birim_tutar, round(d.dakika * p.saatlik_ucret / 60.0, 2) AS tutar, p.para_birimi
      FROM work_declarations d
      JOIN employees e ON e.id = d.employee_id
      JOIN tasks t ON t.id = d.task_id
      LEFT JOIN payment_profiles p ON p.employee_id = d.employee_id
      -- Sabit ücretli kartın saati ayrıca ödenmez (ücret iş başlamadan anlaşılır, sonra değişmez: 0055).
      WHERE d.durum = 'ONAYLANDI' AND d.dakika > 0 AND t.sabit_ucret IS NULL
      UNION ALL
      SELECT a.employee_id, e.calisma_turu, 'STORY_POINT', a.kaynak_id, a.gun, coalesce(t.baslik, ''), a.miktar,
             ${SP_PRIMI_USD}::numeric, a.miktar * ${SP_PRIMI_USD}::numeric, 'USD'
      FROM achievement_entries a JOIN employees e ON e.id = a.employee_id LEFT JOIN tasks t ON t.id = a.kaynak_id
      -- Sabit ücretli kartın story point primi de ödenmez (Başarı Puanı sayılır).
      WHERE a.tur = 'KART' AND t.sabit_ucret IS NULL
      UNION ALL
      SELECT a.employee_id, e.calisma_turu, 'KUPA', a.kaynak_id, a.gun, r.kupa, r.puan,
             ${KUPA_PUANI_USD}::numeric, round(r.puan * ${KUPA_PUANI_USD}::numeric, 2), 'USD'
      FROM achievement_entries a JOIN employees e ON e.id = a.employee_id JOIN recognitions r ON r.id = a.kaynak_id
      -- İK'nın gizlediği kupa ödenmez (puandan da düşer).
      WHERE a.tur IN ('KUPA', 'BILGELIK') AND r.gizlenme IS NULL
      UNION ALL
      -- Tam zamanlının ödülü performans primi olarak bordroya girer (12 Aralık 2026).
      SELECT d.employee_id, e.calisma_turu, 'ACIK_GOREV', b.id, (d.karar_zamani AT TIME ZONE e.saat_dilimi)::date, b.baslik, 1,
             b.odul, b.odul, b.para_birimi
      FROM bounties b
      JOIN work_declarations d ON d.task_id = b.task_id AND d.teslim AND d.durum = 'ONAYLANDI'
      JOIN employees e ON e.id = d.employee_id
      WHERE b.odul > 0 AND b.iptal_zamani IS NULL
      UNION ALL
      -- İş başına sabit ücret: teslim onaylanınca beyana kilitlenen tutar.
      SELECT d.employee_id, 'SERBEST', 'SABIT_UCRET', d.id, (d.karar_zamani AT TIME ZONE e.saat_dilimi)::date, t.baslik, 1,
             d.sabit_ucret, d.sabit_ucret, d.sabit_ucret_para_birimi
      FROM work_declarations d
      JOIN employees e ON e.id = d.employee_id
      JOIN tasks t ON t.id = d.task_id
      WHERE d.durum = 'ONAYLANDI' AND d.teslim AND d.sabit_ucret IS NOT NULL
      UNION ALL
      SELECT w.employee_id, w.calisma_turu, 'BASARI_ODULU', w.id, w.donem,
             CASE w.tur
               WHEN 'GUNUN_YILDIZI' THEN 'Günün Yıldızı ' || w.donem::text
               WHEN 'HAFTANIN_MVP' THEN 'Haftanın En İyisi, ' || w.donem::text || ' haftası'
               ELSE CASE w.kademe WHEN 'BRONZ' THEN 'Bronz' WHEN 'GUMUS' THEN 'Gümüş' WHEN 'ALTIN' THEN 'Altın' ELSE 'Süpernova VIP' END
                    || ' Kademe, ' || to_char(w.donem, 'YYYY-MM')
             END,
             1, w.tutar, w.tutar, w.para_birimi
      FROM achievement_awards w
      UNION ALL
      -- Dış pazarlamacının komisyonu: tahsilat × satışa onayda kilitlenen oran (miktar tahsilat, birim tutar oran/100).
      SELECT s.pazarlamaci_id, 'PAZARLAMACI', 'KOMISYON', c.id, c.tahsil_tarihi, m.unvan || ' — ' || o.ad, c.tutar,
             round(s.komisyon_orani / 100, 4), round(c.tutar * s.komisyon_orani / 100, 2), c.para_birimi
      FROM marketing_collections c
      JOIN marketing_sales s ON s.id = c.satis_id
      JOIN marketing_customers m ON m.id = s.musteri_id
      JOIN sales_offerings o ON o.id = s.offering_id
      UNION ALL
      -- Satış ilanı primi: ilana bağlı satışın ilk tahsilat günüyle (0059).
      SELECT l.alan_id, 'PAZARLAMACI', 'ILAN_PRIMI', l.id, ilk.gun, l.baslik, 1, l.prim, l.prim, l.prim_para_birimi
      FROM marketing_listings l
      JOIN LATERAL (SELECT min(c.tahsil_tarihi) AS gun FROM marketing_collections c WHERE c.satis_id = l.satis_id) ilk ON ilk.gun IS NOT NULL
      WHERE l.durum = 'SATILDI' AND l.prim IS NOT NULL
    ) x
    WHERE x.gun <= ${kesim}::date ${k}
      AND NOT EXISTS (SELECT 1 FROM payout_lines l WHERE l.kalem = x.kalem AND l.kaynak_id = x.kaynak_id AND NOT l.bekletildi)
    ORDER BY x.employee_id, x.gun, x.kalem, x.kaynak_id`;
  return (await db.execute(q)).rows as unknown as KaynakRow[];
}

export interface KisiRow {
  id: string;
  crm_personel_id: string;
  ad_soyad: string | null;
  sehir: string | null;
  calisma_turu: "TAM_ZAMANLI" | "SERBEST" | "PAZARLAMACI";
  ulke: "TR" | "DE" | "US" | null;
  para_birimi: ParaBirimi | null;
  saatlik_ucret: string | null;
  belge_turu: Payout["belge_turu"];
  vergi_kaydi_tarihi: string | null;
  profil_var: boolean;
}

export async function payoutPeople(db: Executor, ids: string[]): Promise<Map<string, KisiRow>> {
  if (!ids.length) return new Map();
  const rows = (await db.execute(sql`
    SELECT e.id, e.crm_personel_id, e.ad_soyad, e.sehir, e.calisma_turu, p.ulke, p.para_birimi, p.saatlik_ucret::text AS saatlik_ucret,
           p.belge_turu, p.vergi_kaydi_tarihi::text AS vergi_kaydi_tarihi, p.employee_id IS NOT NULL AS profil_var
    FROM employees e LEFT JOIN payment_profiles p ON p.employee_id = e.id
    WHERE e.id = ANY(${sql.param(ids)}::uuid[])`)).rows as unknown as KisiRow[];
  return new Map(rows.map((r) => [r.id, r]));
}

const yuvarla = (n: number) => Math.round(n * 100) / 100;
export const cevir = (tutar: number, kaynak: ParaBirimi, hedef: ParaBirimi, kur: Kurlar) => yuvarla((tutar / kur[kaynak]) * kur[hedef]);

export function kupaAdi(kod: string): string {
  return KUPA_ADI[kod] ?? kod;
}

/**
 * Kalemleri kişi ve çalışma türü başına hakedişe toplar; ödeme tutarı ayın kuruyla hakedişin para birimine çevrilir.
 * Türü değişen kişinin eski türden kalan kalemleri ayrı hakedişe girer: serbest döneminin saatleri faturayla, tam
 * zamanlı döneminin ödülleri bordroyla ödenir. Serbest uzman ve pazarlamacı hizmet bedelini faturalar.
 */
export function buildPayouts(ay: string, kaynaklar: KaynakRow[], kisiler: Map<string, KisiRow>, kur: Kurlar): Payout[] {
  const gruplar = new Map<string, KaynakRow[]>();
  for (const r of kaynaklar) gruplar.set(`${r.employee_id}|${r.tur}`, [...(gruplar.get(`${r.employee_id}|${r.tur}`) ?? []), r]);
  const sonuc: Payout[] = [];
  for (const [anahtar, satirlar] of gruplar) {
    const id = anahtar.split("|")[0]!;
    const tur = satirlar[0]!.tur;
    const p = kisiler.get(id);
    if (!p) continue;
    const serbest = tur !== "TAM_ZAMANLI";
    const para: ParaBirimi = p.para_birimi ?? "USD";
    const ucretsizSaat = satirlar.some((s) => s.kalem === "SAAT" && s.tutar === null);
    const neden = !serbest
      ? null
      : !p.profil_var
        ? ("ODEME_PROFILI_YOK" as const)
        : !p.belge_turu || !p.vergi_kaydi_tarihi
          ? ("VERGI_KAYDI_YOK" as const)
          : ucretsizSaat
            ? ("SAATLIK_UCRET_YOK" as const)
            : null;
    const kalemler: PayoutLine[] = satirlar.map((s) => {
      const lp: ParaBirimi = s.para_birimi ?? para;
      const tutar = s.tutar === null ? 0 : Number(s.tutar);
      return {
        kalem: s.kalem,
        kaynak_id: s.kaynak_id,
        gun: s.gun,
        aciklama: s.kalem === "KUPA" ? kupaAdi(s.aciklama) : s.aciklama,
        miktar: Number(s.miktar),
        birim_tutar: s.birim_tutar === null ? 0 : Number(s.birim_tutar),
        tutar,
        para_birimi: lp,
        odeme_tutari: cevir(tutar, lp, para, kur),
      };
    });
    sonuc.push({
      id: null,
      ay,
      calisan: { employee_id: id, ad_soyad: p.ad_soyad, sehir: p.sehir },
      crm_personel_id: p.crm_personel_id,
      calisma_turu: tur,
      odeme_turu: serbest ? "HIZMET_BEDELI" : "PERFORMANS_PRIMI",
      ulke: p.ulke,
      belge_turu: p.belge_turu,
      para_birimi: para,
      toplam: yuvarla(kalemler.reduce((t, k) => t + (k.odeme_tutari ?? 0), 0)),
      durum: !serbest ? "BORDRO" : neden ? "BEKLETILDI" : "ODENECEK",
      bekletme_nedeni: neden,
      kalemler,
    });
  }
  return sonuc.sort(
    (a, b) =>
      (a.calisan.ad_soyad ?? "").localeCompare(b.calisan.ad_soyad ?? "", "tr") || a.crm_personel_id.localeCompare(b.crm_personel_id) || a.calisma_turu.localeCompare(b.calisma_turu),
  );
}

/** Durum ve para birimine göre toplamlar. */
export function totals(hakedisler: Payout[]) {
  const m = new Map<string, { durum: Payout["durum"]; para_birimi: ParaBirimi; kisi: number; tutar: number }>();
  for (const h of hakedisler) {
    const key = `${h.durum}:${h.para_birimi}`;
    const t = m.get(key) ?? { durum: h.durum, para_birimi: h.para_birimi, kisi: 0, tutar: 0 };
    t.kisi++;
    t.tutar = yuvarla(t.tutar + h.toplam);
    m.set(key, t);
  }
  return [...m.values()].sort((a, b) => a.durum.localeCompare(b.durum) || a.para_birimi.localeCompare(b.para_birimi));
}
