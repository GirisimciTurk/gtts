/**
 * Birleşik Başarı Puanı (BP), Günün Yıldızı, Haftanın En İyisi ve aylık kademe (SynergyHub 5. aşama,
 * 0051_basari_puani.sql).
 *
 * Kalemler kaynaklarından hesaplanır (kalemlerSql): tam zamanlının kapanmış günü (MESAI), serbest uzmanın
 * onaylanan beyanı (BEYAN), tamamlanan story point'li kart (KART), alınan kupa (KUPA, BILGELIK). Gün kişinin
 * saat dilimindeki tarihtir. Günlük iş (jobs/daily-compute.ts) herkes için kapanan günleri sırayla kesinleştirir:
 * kalemler deftere yazılır, günün yıldızı seçilir; pazar kesinleşince haftanın en iyisi, ayın son günü
 * kesinleşince aylık kademe. Kesinleşen kalem ve ödül değişmez; bir kaynak (kart, beyan, kupa) bir kez sayılır.
 */
import { sql, type SQL } from "drizzle-orm";
import { BP_KURALI, GUNUN_YILDIZI_ODULU, KADEMELER, MVP_ODULU, type Kademe } from "@gtts/api";
import { queryRows, type Db } from "./db/client.js";
import { loadPreferences } from "./preferences.js";

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/** Bir çalıştırmada en fazla bu kadar gün kesinleşir (uzun kesintiden sonra yetişme). */
const EN_FAZLA_GUN = 40;

export function gunEkle(gun: string, n: number): string {
  const d = new Date(`${gun}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** Ayın son günü (YYYY-AA → YYYY-AA-GG). */
export function ayinSonu(ay: string): string {
  const [y, m] = ay.split("-").map(Number) as [number, number];
  return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
}

/** Bir anın saat dilimindeki takvim tarihi. */
export function yerelTarih(an: Date, tz: string): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: tz }).format(an);
}

/**
 * [bas, bit] günlerinin henüz deftere yazılmamış BP kalemleri (kişi verilirse yalnızca onun). Sütunlar:
 * employee_id, gun, tur, miktar, bp, kaynak_id. Saat kalemlerinde her yarım saat 1 BP (aşağı yuvarlanır).
 */
export function kalemlerSql(bas: string, bit: string, kisi: string | null): SQL {
  const k = (col: SQL) => (kisi ? sql`AND ${col} = ${kisi}` : sql``);
  // Zaman damgalı kaynaklar önce UTC'de bir gün geniş aralıkla daraltılır; yerel tarih dışta süzülür.
  const aralik = (col: SQL) => sql`${col} >= ${bas}::date - 1 AND ${col} < ${bit}::date + 2`;
  return sql`
    SELECT x.employee_id, x.gun, x.tur, x.miktar, x.bp, x.kaynak_id FROM (
      SELECT s.employee_id, s.is_gunu AS gun, 'MESAI'::text AS tur, s.net_calisma_sn / 60 AS miktar,
             (s.net_calisma_sn / 60) * ${BP_KURALI.saat}::int / 60 AS bp, NULL::uuid AS kaynak_id
      FROM daily_summaries s
      WHERE s.is_gunu BETWEEN ${bas}::date AND ${bit}::date AND s.net_calisma_sn > 0 ${k(sql`s.employee_id`)}
      UNION ALL
      SELECT d.employee_id, (d.karar_zamani AT TIME ZONE e.saat_dilimi)::date, 'BEYAN', d.dakika,
             d.dakika * ${BP_KURALI.saat}::int / 60, d.id
      FROM work_declarations d JOIN employees e ON e.id = d.employee_id
      WHERE d.durum = 'ONAYLANDI' AND d.dakika > 0 AND ${aralik(sql`d.karar_zamani`)} ${k(sql`d.employee_id`)}
      UNION ALL
      SELECT t.atanan_id, (t.tamamlanma_zamani AT TIME ZONE e.saat_dilimi)::date, 'KART', t.story_point,
             t.story_point * ${BP_KURALI.story_point}::int, t.id
      FROM tasks t JOIN employees e ON e.id = t.atanan_id
      WHERE t.durum = 'TAMAMLANDI' AND t.story_point IS NOT NULL AND ${aralik(sql`t.tamamlanma_zamani`)} ${k(sql`t.atanan_id`)}
        -- Serbest uzmanın ve Açık Görevin kartı yalnızca onaylanan teslimle sayılır (fikri mülkiyet devri onaylı).
        AND (e.calisma_turu = 'TAM_ZAMANLI' AND NOT EXISTS (SELECT 1 FROM bounties b WHERE b.task_id = t.id)
             OR EXISTS (SELECT 1 FROM work_declarations d WHERE d.task_id = t.id AND d.teslim AND d.durum = 'ONAYLANDI'))
      UNION ALL
      SELECT r.alan_id, (r.zaman AT TIME ZONE e.saat_dilimi)::date,
             CASE WHEN r.kupa = 'BILGELIK' THEN 'BILGELIK' ELSE 'KUPA' END, 1,
             CASE WHEN r.kupa = 'BILGELIK' THEN ${BP_KURALI.bilgelik}::int ELSE ${BP_KURALI.kupa}::int END, r.id
      FROM recognitions r JOIN employees e ON e.id = r.alan_id
      WHERE r.gizlenme IS NULL AND ${aralik(sql`r.zaman`)} ${k(sql`r.alan_id`)}
    ) x
    WHERE x.gun BETWEEN ${bas}::date AND ${bit}::date AND x.bp > 0
      AND (x.kaynak_id IS NULL OR NOT EXISTS (
        SELECT 1 FROM achievement_entries a WHERE a.tur = x.tur AND a.kaynak_id = x.kaynak_id))`;
}

interface OdulRow {
  id: string;
  tur: "GUNUN_YILDIZI" | "HAFTANIN_MVP" | "AYLIK_KADEME";
  donem: string;
  employee_id: string;
  bp: number;
  katki: number | null;
  kademe: Kademe | null;
  tutar: string;
  calisma_turu: string;
  izin_gun: number;
  egitim_butcesi: boolean;
}
const ODUL_DONUSU = sql`RETURNING id, tur, donem::text AS donem, employee_id, bp, katki, kademe, tutar::text AS tutar,
  calisma_turu, izin_gun, egitim_butcesi`;

const KADEME_ADI: Record<Kademe, { tr: string; en: string }> = {
  BRONZ: { tr: "Bronz", en: "Bronze" },
  GUMUS: { tr: "Gümüş", en: "Silver" },
  ALTIN: { tr: "Altın", en: "Gold" },
  SUPERNOVA: { tr: "Süpernova VIP", en: "Supernova VIP" },
};
export const kademeAdi = (k: Kademe, en = false) => KADEME_ADI[k][en ? "en" : "tr"];

async function rows<T>(tx: Tx, q: SQL): Promise<T[]> {
  return (await tx.execute(q)).rows as T[];
}

/**
 * Ödül alabilenler: pazarlamacı Başarı Puanı ödüllerine katılmaz (dış pazarlamacı, 9 Aralık 2026); türü sonradan
 * pazarlamacıya çevrilen kişinin dönemde kalan kalemleri ödül üretmez (achievement_awards yalnızca iki türü tutar).
 */
const ODUL_ALABILIR = sql`NOT EXISTS (SELECT 1 FROM employees p WHERE p.id = a.employee_id AND p.calisma_turu = 'PAZARLAMACI')`;

/** Bir günü kesinleştirir: kalemler, günün yıldızı; pazarsa hafta, ayın son günüyse ay. */
async function kesinlestir(tx: Tx, gun: string): Promise<OdulRow[]> {
  const [yeni] = await rows<{ ok: number }>(tx, sql`
    INSERT INTO achievement_periods (tur, donem) VALUES ('GUN', ${gun}) ON CONFLICT DO NOTHING RETURNING 1 AS ok`);
  if (!yeni) return [];
  await tx.execute(sql`
    INSERT INTO achievement_entries (employee_id, gun, tur, miktar, bp, kaynak_id)
    SELECT employee_id, gun, tur, miktar, bp, kaynak_id FROM (${kalemlerSql(gun, gun, null)}) k
    ON CONFLICT DO NOTHING`);

  // Günün Yıldızı: katkı (saat hariç BP) en yüksek; eşitlikte toplam BP; o da eşitse hepsi.
  const oduller = await rows<OdulRow>(tx, sql`
    WITH g AS (
      SELECT a.employee_id, coalesce(sum(a.bp) FILTER (WHERE a.tur IN ('KART', 'KUPA', 'BILGELIK')), 0)::int AS katki,
             sum(a.bp)::int AS bp
      FROM achievement_entries a WHERE a.gun = ${gun} AND ${ODUL_ALABILIR} GROUP BY a.employee_id
    ), en AS (SELECT katki, bp FROM g WHERE katki > 0 ORDER BY katki DESC, bp DESC LIMIT 1)
    INSERT INTO achievement_awards (tur, donem, employee_id, bp, katki, tutar, calisma_turu)
    SELECT 'GUNUN_YILDIZI', ${gun}, g.employee_id, g.bp, g.katki, ${GUNUN_YILDIZI_ODULU}, e.calisma_turu
    FROM g JOIN en ON en.katki = g.katki AND en.bp = g.bp JOIN employees e ON e.id = g.employee_id
    ON CONFLICT DO NOTHING ${ODUL_DONUSU}`);

  const [{ isodow, ay_sonu }] = (await rows<{ isodow: number; ay_sonu: boolean }>(tx, sql`
    SELECT extract(isodow FROM ${gun}::date)::int AS isodow, extract(day FROM ${gun}::date + 1)::int = 1 AS ay_sonu`)) as [
    { isodow: number; ay_sonu: boolean },
  ];
  if (isodow === 7) {
    const hafta = gunEkle(gun, -6);
    const [h] = await rows<{ ok: number }>(tx, sql`
      INSERT INTO achievement_periods (tur, donem) VALUES ('HAFTA', ${hafta}) ON CONFLICT DO NOTHING RETURNING 1 AS ok`);
    if (h) {
      oduller.push(...(await rows<OdulRow>(tx, sql`
        WITH g AS (
          SELECT employee_id, sum(bp)::int AS bp FROM achievement_entries a
          WHERE gun BETWEEN ${hafta}::date AND ${gun}::date AND ${ODUL_ALABILIR} GROUP BY employee_id
        )
        INSERT INTO achievement_awards (tur, donem, employee_id, bp, tutar, calisma_turu)
        SELECT 'HAFTANIN_MVP', ${hafta}, g.employee_id, g.bp, ${MVP_ODULU}, e.calisma_turu
        FROM g JOIN employees e ON e.id = g.employee_id
        WHERE g.bp > 0 AND g.bp = (SELECT max(bp) FROM g)
        ON CONFLICT DO NOTHING ${ODUL_DONUSU}`)));
    }
  }
  if (ay_sonu) {
    const ay = `${gun.slice(0, 7)}-01`;
    const [a] = await rows<{ ok: number }>(tx, sql`
      INSERT INTO achievement_periods (tur, donem) VALUES ('AY', ${ay}) ON CONFLICT DO NOTHING RETURNING 1 AS ok`);
    if (a) {
      const esikler = sql.join(
        KADEMELER.map((k) => sql`(${k.kod}::text, ${k.esik}::int, ${k.tutar}::numeric, ${k.izin_gun}::int, ${k.egitim_butcesi}::boolean)`),
        sql`, `,
      );
      const kademe = await rows<OdulRow>(tx, sql`
        WITH g AS (
          SELECT employee_id, sum(bp)::int AS bp FROM achievement_entries a
          WHERE gun BETWEEN ${ay}::date AND ${gun}::date AND ${ODUL_ALABILIR} GROUP BY employee_id
        ), k (kod, esik, tutar, izin_gun, egitim) AS (VALUES ${esikler}),
        sec AS (
          SELECT DISTINCT ON (g.employee_id) g.employee_id, g.bp, k.*
          FROM g JOIN k ON g.bp >= k.esik ORDER BY g.employee_id, k.esik DESC
        )
        INSERT INTO achievement_awards (tur, donem, employee_id, bp, kademe, tutar, calisma_turu, izin_gun, egitim_butcesi)
        SELECT 'AYLIK_KADEME', ${ay}, s.employee_id, s.bp, s.kod, s.tutar, e.calisma_turu,
               CASE WHEN e.calisma_turu = 'TAM_ZAMANLI' THEN s.izin_gun ELSE 0 END,
               e.calisma_turu = 'TAM_ZAMANLI' AND s.egitim
        FROM sec s JOIN employees e ON e.id = s.employee_id
        ON CONFLICT DO NOTHING ${ODUL_DONUSU}`);
      // Ücretli izin yıllık izin bakiyesine düzeltme olarak eklenir.
      for (const o of kademe.filter((o) => o.izin_gun > 0)) {
        await tx.execute(sql`
          INSERT INTO leave_balances (employee_id, hareket, gun, gerekce)
          VALUES (${o.employee_id}, 'DUZELTME', ${o.izin_gun},
                  ${`Başarı Puanı: ${kademeAdi(o.kademe!)} Kademe (${gun.slice(0, 7)}), ücretli izin`})`);
      }
      oduller.push(...kademe);
    }
  }
  await bildir(tx, oduller);
  return oduller;
}

async function bildir(tx: Tx, oduller: OdulRow[]): Promise<void> {
  if (!oduller.length) return;
  // İşlemin içinden: havuzdan ikinci bağlantı istenmez.
  const tercih = await loadPreferences(tx, [...new Set(oduller.map((o) => o.employee_id))]);
  for (const o of oduller) {
    const en = tercih.get(o.employee_id)?.dil === "en";
    const serbest = o.calisma_turu === "SERBEST";
    const tutar = Number(o.tutar).toLocaleString(en ? "en-US" : "tr-TR");
    const odeme = en
      ? serbest ? `${tutar} USD success fee (add it to your invoice)` : `${tutar} USD performance bonus (paid with payroll)`
      : serbest ? `${tutar} USD başarıya bağlı ek hizmet bedeli (faturana eklenir)` : `${tutar} USD performans primi (bordroyla ödenir)`;
    let baslik: string;
    let govde: string;
    if (o.tur === "GUNUN_YILDIZI") {
      baslik = en ? `You are the Star of the Day: ${o.donem}` : `Günün Yıldızı sensin: ${o.donem}`;
      govde = en ? `Contribution ${o.katki} BP (${o.bp} BP in total). ${odeme}.` : `Katkı puanın ${o.katki} BP (toplam ${o.bp} BP). ${odeme}.`;
    } else if (o.tur === "HAFTANIN_MVP") {
      baslik = en ? `You are the MVP of the week of ${o.donem}` : `Haftanın En İyisi sensin: ${o.donem} haftası`;
      govde = en
        ? `${o.bp} BP this week. ${odeme}; a special thank-you at Friday's Demo Day.`
        : `Haftalık ${o.bp} BP. ${odeme}; Cuma Demo Day'de özel teşekkür hakkın var.`;
    } else {
      const ad = kademeAdi(o.kademe!, en);
      const ek = [
        o.izin_gun ? (en ? `${o.izin_gun} paid day(s) off, added to your leave balance` : `${o.izin_gun} gün ücretli izin (izin bakiyene eklendi)`) : null,
        o.egitim_butcesi ? (en ? "a training budget" : "eğitim bütçesi") : null,
      ].filter(Boolean);
      baslik = en ? `${o.donem.slice(0, 7)}: ${ad} tier` : `${o.donem.slice(0, 7)}: ${ad} Kademe`;
      govde = (en ? `${o.bp} BP this month. ${odeme}` : `Aylık ${o.bp} BP. ${odeme}`) + (ek.length ? (en ? `, plus ${ek.join(" and ")}.` : `; ayrıca ${ek.join(" ve ")}.`) : ".");
    }
    await tx.execute(sql`
      INSERT INTO notifications (alici_id, tur, anahtar, baslik, govde, baglanti)
      VALUES (${o.employee_id}, 'BASARI', ${`basari:${o.tur}:${o.donem}`}, ${baslik.slice(0, 200)}, ${govde.slice(0, 1000)},
              ${JSON.stringify({ ekran: "basari", ay: o.donem.slice(0, 7) })}::jsonb)
      ON CONFLICT (alici_id, anahtar) DO NOTHING`);
  }
}

/**
 * `sonGun`e kadar (dahil) kesinleşmemiş günleri sırayla kesinleştirir; her gün ayrı işlemdir. Hiç kesinleşen
 * gün yoksa yalnızca `sonGun` kesinleşir (geçmişe dönük ödül verilmez).
 */
export async function finalizeAchievements(db: Db, sonGun: string): Promise<{ gun: number; odul: number }> {
  const [p] = await queryRows<{ son: string | null }>(db, sql`
    SELECT max(donem)::text AS son FROM achievement_periods WHERE tur = 'GUN'`);
  const gunler: string[] = [];
  for (let g = p?.son ? gunEkle(p.son, 1) : sonGun; g <= sonGun && gunler.length < EN_FAZLA_GUN; g = gunEkle(g, 1)) gunler.push(g);
  let odul = 0;
  for (const g of gunler) odul += (await db.transaction((tx) => kesinlestir(tx, g))).length;
  return { gun: gunler.length, odul };
}
