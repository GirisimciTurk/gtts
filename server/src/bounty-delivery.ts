/**
 * Tam zamanlının Açık Görev teslimi (12 Aralık 2026 kararı: tam zamanlılar da ilan üstlenir).
 *
 * Tam zamanlının süresi ajandan gelir, saat beyanı yazmaz; işi bitince teslim eder. Teslim, kartın süresiz bir
 * teslim beyanıdır ve ilanı yayımlayanın onayına düşer. Karar serbest uzmanınkiyle aynı yerde verilir
 * (src/routes/work.ts, decide): onay kartı tamamlar, story point Başarı Puanına girer, Açık Görev Kupası verilir,
 * ödül hakedişe performans primi olarak girer (src/payouts.ts). Ret kartı yeniden açık bırakır.
 *
 * Fikri mülkiyet iş sözleşmesiyle şirkettedir: ayrı devir metni onaylatılmaz, beyana IP_IS_SOZLESMESI yazılır.
 * Teslimin yolları: Günlük işlerim'de kartı yapıldı işaretlemek, akşam raporunda "Tamamlandı" seçmek ya da Açık
 * Görev Pazarı'nda "Teslim et". Onay bekleyen teslim geri çekilebilir (işareti kaldırmak ya da "Teslimi geri çek").
 */
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { IP_IS_SOZLESMESI } from "@gtts/api";
import type { Db } from "./db/client.js";
import { HttpError } from "./http-error.js";
import { loadPreferences } from "./preferences.js";

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

interface Kart {
  bounty_id: string;
  baslik: string;
  yayimlayan_id: string;
  alan_id: string | null;
  iptal: boolean;
  serbest: boolean;
  ad: string;
  hafta: string;
  teslim: "BEKLIYOR" | "ONAYLANDI" | null;
}

/** Görev bir Açık Görev kartıysa ilanını kilitler ve okur; değilse undefined. */
async function kartOf(tx: Tx, empId: string, saatDilimi: string, taskId: string): Promise<Kart | undefined> {
  // Önce ilan kilitlenir (bırakma, iptal ve beyan gönderimiyle aynı sıra: src/routes/work.ts), sonra okunur.
  const kilit = await tx.execute(sql`SELECT id FROM bounties WHERE task_id = ${taskId} FOR UPDATE`);
  if (!kilit.rowCount) return undefined;
  return (
    await tx.execute(sql`
      SELECT b.id AS bounty_id, b.baslik, b.yayimlayan_id, b.alan_id, b.iptal_zamani IS NOT NULL AS iptal,
             e.calisma_turu = 'SERBEST' AS serbest, coalesce(e.ad_soyad, e.crm_personel_id) AS ad,
             date_trunc('week', now() AT TIME ZONE ${saatDilimi})::date::text AS hafta,
             (SELECT x.durum FROM work_declarations x
              WHERE x.task_id = b.task_id AND x.teslim AND x.durum IN ('BEKLIYOR', 'ONAYLANDI') LIMIT 1) AS teslim
      FROM bounties b JOIN employees e ON e.id = ${empId}
      WHERE b.task_id = ${taskId}`)
  ).rows[0] as unknown as Kart;
}

/** Görev Açık Görev kartı mı (kilitlemeden). */
export async function acikGorevKarti(tx: Pick<Tx, "execute">, taskId: string): Promise<boolean> {
  return Boolean((await tx.execute(sql`SELECT 1 FROM bounties WHERE task_id = ${taskId}`)).rowCount);
}

/**
 * Kartı teslim eder: süresiz teslim beyanı ilanı yayımlayanın onayına düşer, ona bildirim gider. Teslim zaten onay
 * bekliyorsa bir şey değişmez. `kati` değilse (akşam raporu) teslim edilemeyen kart sessizce geçilir; günü kapatmayı
 * engellemez. Dönüş: kart Açık Görev kartı mı.
 */
export async function deliverBounty(
  tx: Tx,
  emp: { id: string; saatDilimi: string },
  taskId: string,
  opts: { kati: boolean; now: Date },
): Promise<boolean> {
  const k = await kartOf(tx, emp.id, emp.saatDilimi, taskId);
  if (!k) return false;
  const engel =
    k.alan_id !== emp.id || k.iptal
      ? "Bu Açık Görev artık senin değil; teslim edilemez"
      : k.serbest
        ? "Serbest uzman teslimi İş beyanım ekranından, fikri mülkiyet devri onayıyla bildirir"
        : k.teslim === "ONAYLANDI"
          ? "Bu işin teslimi onaylandı"
          : null;
  if (engel) {
    if (opts.kati) throw new HttpError(409, engel);
    return true;
  }
  if (k.teslim === "BEKLIYOR") return true;
  const ts = opts.now.toISOString();
  const r = await tx.execute(sql`
    INSERT INTO work_declarations AS d
      (id, employee_id, task_id, hafta, dakika, teslim, ip_devri_surum, ip_devri_zamani, durum, gonderme_zamani)
    VALUES (${randomUUID()}, ${emp.id}, ${taskId}, ${k.hafta}::date, 0, true, ${IP_IS_SOZLESMESI}, ${ts}, 'BEKLIYOR', ${ts})
    ON CONFLICT (employee_id, task_id, hafta) DO UPDATE SET
      dakika = 0, teslim = true, ip_devri_surum = EXCLUDED.ip_devri_surum, ip_devri_zamani = EXCLUDED.ip_devri_zamani,
      durum = 'BEKLIYOR', gonderme_zamani = EXCLUDED.gonderme_zamani, karar_veren_id = NULL, karar_zamani = NULL,
      red_gerekcesi = NULL, guncelleme = now()
    WHERE d.durum <> 'ONAYLANDI'`);
  if (!r.rowCount) {
    if (opts.kati) throw new HttpError(409, "Bu kartın bu haftaki beyanı onaylandı; değişmez");
    return true;
  }
  const en = (await loadPreferences(tx, [k.yayimlayan_id])).get(k.yayimlayan_id)?.dil === "en";
  const [baslik, govde] = en
    ? [`Open task delivered: ${k.baslik}`, `${k.ad} delivered this task; awaiting your approval`]
    : [`Açık görev teslim edildi: ${k.baslik}`, `${k.ad} bu işi teslim etti; onayını bekliyor`];
  await tx.execute(sql`
    INSERT INTO notifications (alici_id, tur, anahtar, baslik, govde, baglanti)
    VALUES (${k.yayimlayan_id}, 'BEYAN', ${`acik-gorev-teslim:${k.bounty_id}:${ts}`}, ${baslik.slice(0, 200)}, ${govde.slice(0, 1000)},
            ${JSON.stringify({ ekran: "onaylar" })}::jsonb)
    ON CONFLICT (alici_id, anahtar) DO NOTHING`);
  return true;
}

/** Onay bekleyen teslimi geri çeker; onaylanan teslim geri alınmaz (409). Dönüş: kart Açık Görev kartı mı. */
export async function withdrawDelivery(tx: Tx, emp: { id: string; saatDilimi: string }, taskId: string): Promise<boolean> {
  const k = await kartOf(tx, emp.id, emp.saatDilimi, taskId);
  if (!k) return false;
  if (k.teslim === "ONAYLANDI") throw new HttpError(409, "Teslimi onaylanan iş geri alınamaz");
  await tx.execute(sql`
    DELETE FROM work_declarations WHERE task_id = ${taskId} AND employee_id = ${emp.id} AND teslim AND durum = 'BEKLIYOR'`);
  return true;
}
