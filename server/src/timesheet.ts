/**
 * Aylık geçmiş ve puantaj onayı (0046_puantaj_onayi.sql).
 *
 * Geçmiş: bir ayın her günü için geliş, çıkış, net çalışma, geç gelme, erken çıkma ve devamsızlık; kurallar
 * istisna ekranıyla aynıdır (10 dk tolerans, compute/exceptions.ts). Gün kapanmamışsa o ana kadar hesaplanır.
 *
 * Puantaj onayı: ay bitince çalışan geçmişte gördüğü günleri ve toplamı onaylar ya da gerekçeyle itiraz eder.
 * Karar, puantajın kanonik metnine (yalnızca hesap sonuçları; düzeltme talepleri ve "devam ediyor" gibi anlık
 * alanlar hariç) ve SHA-256 özetine bağlanır. Puantaj sonradan değişirse özet tutmaz: durum DEGISTI olur,
 * çalışan yeniden karar verir. Her karar yeni bir satırdır ve denetim kaydına yazılır (günlük mühürle
 * zincirlenir). Çalışanın kendi onayı, kayıtların yargılamada delil değerini artırır.
 */
import { createHash, randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import type { AgentHistoryResponse, AgentTimesheetResponse, HistoryDay } from "@gtts/api";
import { queryRows, type Db } from "./db/client.js";
import { computeEmployeeDay, type EmployeeRow } from "./compute/recompute.js";
import { subtract } from "./compute/intervals.js";
import { EARLY_LEAVE_TOLERANCE_MS, LATE_TOLERANCE_MS } from "./compute/exceptions.js";
import { addDays, businessDayOf } from "./compute/tz.js";
import { HttpError } from "./http-error.js";
import { mapLimit } from "./map-limit.js";
import { audit } from "./audit.js";

const LEAVE_LIKE = new Set(["RAPORLU", "TATIL", "IZIN", "YARIM_GUN_TATIL", "YARIM_GUN_IZIN"]);
/** Aylık geçmişte aynı anda hesaplanan gün sayısı. */
const HISTORY_CONCURRENCY = 4;

const minutes = (ms: number) => Math.ceil(ms / 60_000);

async function historyDay(db: Db, emp: EmployeeRow, tarih: string, now: Date, duzeltme: HistoryDay["duzeltme"]): Promise<HistoryDay> {
  const { result, closed, calendar } = await computeEmployeeDay(db, emp, tarih, now);
  const t = result.totals;
  const expected = calendar.mesai ? subtract(calendar.mesai, calendar.calisilmayan) : [];
  const first = expected[0];
  const last = expected.at(-1);
  const late = first && t.gelis && t.gelis.getTime() > first.baslangic.getTime() + LATE_TOLERANCE_MS;
  const dayOver = closed || !t.devamEdiyor;
  const early =
    last && t.cikis && dayOver && !t.tahminiCikis && t.cikis.getTime() < last.bitis.getTime() - EARLY_LEAVE_TOLERANCE_MS;
  return {
    tarih,
    gun_durumu: t.gunDurumu,
    beklenen_baslangic: first?.baslangic.toISOString() ?? null,
    gelis: t.gelis?.toISOString() ?? null,
    cikis: t.cikis?.toISOString() ?? null,
    tahmini_cikis: t.tahminiCikis,
    devam_ediyor: t.devamEdiyor,
    net_calisma_sn: t.netCalismaSn,
    beklenen_sn: t.beklenenSn,
    gec_dk: late ? minutes(t.gelis!.getTime() - first.baslangic.getTime()) : null,
    erken_dk: early ? minutes(last.bitis.getTime() - t.cikis!.getTime()) : null,
    devamsiz: expected.length > 0 && closed && !t.gelis,
    duzeltme,
  };
}

/** Bir ayın geçmişi (bugüne kadar; işe girişten önceki günler yok). Gelecek ay 400. */
export async function monthHistory(db: Db, emp: EmployeeRow, ay: string, now: Date): Promise<AgentHistoryResponse> {
  const bugun = businessDayOf(now, emp.saatDilimi);
  const ilk = `${ay}-01`;
  if (ilk > bugun) throw new HttpError(400, "Gelecek bir ay sorgulanamaz");
  const [kart] = await queryRows<{ ise_giris: string | null }>(db, sql`SELECT ise_giris::text FROM employees WHERE id = ${emp.id}`);
  const ise_giris = kart?.ise_giris ?? null;
  const days: string[] = [];
  for (let d = ilk; d.startsWith(ay) && d <= bugun; d = addDays(d, 1)) {
    if (!ise_giris || d >= ise_giris) days.push(d);
  }
  // Her günün en son mesai düzeltme talebi.
  const duzeltmeler = await queryRows<{
    is_gunu: string;
    id: string;
    durum: "BEKLIYOR" | "ONAYLANDI" | "REDDEDILDI";
    gelis: string | null;
    cikis: string | null;
    gerekce: string;
    karar_gerekcesi: string | null;
  }>(
    db,
    sql`SELECT DISTINCT ON (is_gunu) is_gunu::text, id, durum, yeni_deger->>'gelis' AS gelis, yeni_deger->>'cikis' AS cikis,
               gerekce, karar_gerekcesi
        FROM corrections
        WHERE employee_id = ${emp.id} AND tur = 'MESAI' AND is_gunu >= ${ilk}::date AND is_gunu <= ${bugun}::date
        ORDER BY is_gunu, talep_zamani DESC`,
  );
  const iso = (t: string | null) => (t ? new Date(t).toISOString() : null);
  const duzeltme = new Map(
    duzeltmeler.map((c) => [
      c.is_gunu,
      { id: c.id, durum: c.durum, gelis: iso(c.gelis), cikis: iso(c.cikis), gerekce: c.gerekce, karar_gerekcesi: c.karar_gerekcesi },
    ]),
  );
  // Her gün ~10 sorgu: ayın günleri sırayla, aynı anda en fazla dördü hesaplanır (havuz 10 bağlantı).
  const gunler = await mapLimit(days, HISTORY_CONCURRENCY, (d) => historyDay(db, emp, d, now, duzeltme.get(d) ?? null));
  const beklenen = gunler.filter((g) => g.beklenen_baslangic !== null);
  return {
    ay,
    gunler,
    toplam: {
      is_gunu: beklenen.length,
      gelinen_gun: gunler.filter((g) => g.gelis !== null).length,
      gec_gun: gunler.filter((g) => g.gec_dk !== null).length,
      toplam_gec_dk: gunler.reduce((s, g) => s + (g.gec_dk ?? 0), 0),
      erken_gun: gunler.filter((g) => g.erken_dk !== null).length,
      devamsiz_gun: gunler.filter((g) => g.devamsiz).length,
      izinli_gun: gunler.filter((g) => LEAVE_LIKE.has(g.gun_durumu)).length,
      net_calisma_sn: gunler.reduce((s, g) => s + g.net_calisma_sn, 0),
      beklenen_sn: gunler.reduce((s, g) => s + g.beklenen_sn, 0),
    },
  };
}

/**
 * Puantajın kanonik metni: alan sırası sabit JSON. Yalnızca hesap sonuçları; düzeltme talepleri ve anlık
 * alanlar (devam ediyor) dahil değildir. Biçim değişirse eski kararlar DEGISTI görünür: yeni alan eklemek
 * için `surum` artırılır.
 */
export function timesheetText(employeeId: string, h: AgentHistoryResponse): string {
  const t = h.toplam;
  return JSON.stringify({
    surum: 1,
    calisan: employeeId,
    ay: h.ay,
    gunler: h.gunler.map((g) => [
      g.tarih, g.gun_durumu, g.beklenen_baslangic, g.gelis, g.cikis, g.tahmini_cikis, g.net_calisma_sn, g.beklenen_sn,
      g.gec_dk, g.erken_dk, g.devamsiz,
    ]),
    toplam: [t.is_gunu, t.gelinen_gun, t.gec_gun, t.toplam_gec_dk, t.erken_gun, t.devamsiz_gun, t.izinli_gun, t.net_calisma_sn, t.beklenen_sn],
  });
}

const sha256 = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");

interface DecisionRow {
  karar: "ONAY" | "ITIRAZ";
  zaman: Date;
  itiraz: string | null;
  ozet: string;
}

async function lastDecision(db: Db, employeeId: string, ay: string): Promise<DecisionRow | null> {
  const [r] = await queryRows<DecisionRow>(db, sql`
    SELECT karar, zaman, itiraz, ozet FROM timesheet_approvals
    WHERE employee_id = ${employeeId} AND ay = ${ay} ORDER BY zaman DESC, id LIMIT 1`);
  return r ?? null;
}

interface Evaluated {
  yanit: AgentTimesheetResponse;
  icerik: string | null;
}

async function evaluate(db: Db, emp: EmployeeRow, ay: string, now: Date): Promise<Evaluated> {
  const bugun = businessDayOf(now, emp.saatDilimi);
  const son = await lastDecision(db, emp.id, ay);
  const son_karar = son && { karar: son.karar, zaman: son.zaman.toISOString(), itiraz: son.itiraz, ozet: son.ozet };
  const yanit = (durum: AgentTimesheetResponse["durum"], ozet: string | null = null): AgentTimesheetResponse => ({ ay, durum, ozet, son_karar });
  if (bugun.slice(0, 7) <= ay) return { yanit: yanit("HAZIR_DEGIL"), icerik: null };
  const h = await monthHistory(db, emp, ay, now);
  if (h.toplam.is_gunu === 0 && h.gunler.every((g) => g.gelis === null)) return { yanit: yanit("BOS"), icerik: null };
  if (h.gunler.some((g) => g.duzeltme?.durum === "BEKLIYOR")) return { yanit: yanit("DUZELTME_BEKLIYOR"), icerik: null };
  const icerik = timesheetText(emp.id, h);
  const ozet = sha256(icerik);
  if (!son) return { yanit: yanit("BEKLIYOR", ozet), icerik };
  if (son.ozet !== ozet) return { yanit: yanit("DEGISTI", ozet), icerik };
  return { yanit: yanit(son.karar === "ONAY" ? "ONAYLANDI" : "ITIRAZ", ozet), icerik };
}

export async function timesheetStatus(db: Db, emp: EmployeeRow, ay: string, now: Date): Promise<AgentTimesheetResponse> {
  return (await evaluate(db, emp, ay, now)).yanit;
}

/**
 * Onay ya da itiraz. Puantaj çalışanın gördüğünden farklıysa (özet) 409; karar verilemeyen durumda 409.
 * Aynı puantaja aynı karar yeniden gönderilirse yeni satır yazılmaz.
 */
export async function decideTimesheet(
  db: Db,
  emp: EmployeeRow,
  body: { ay: string; ozet: string; karar: "ONAY" | "ITIRAZ"; itiraz?: string },
  ctx: { deviceId: string | null; ip: string | null },
  now: Date,
): Promise<AgentTimesheetResponse> {
  const { yanit, icerik } = await evaluate(db, emp, body.ay, now);
  if (yanit.durum === "HAZIR_DEGIL") throw new HttpError(409, "Ay bitmeden puantaj onaylanamaz");
  if (yanit.durum === "BOS") throw new HttpError(409, "Bu ay için puantaj yok");
  if (yanit.durum === "DUZELTME_BEKLIYOR") throw new HttpError(409, "Bekleyen düzeltme talebi sonuçlanınca puantaj onaylanabilir");
  if (yanit.ozet !== body.ozet || !icerik) throw new HttpError(409, "Puantaj sen bakarken değişti; yeniden bak");
  const ayni = yanit.son_karar?.ozet === body.ozet && yanit.son_karar.karar === body.karar && (yanit.son_karar.itiraz ?? undefined) === body.itiraz;
  if (ayni) return yanit;
  await db.transaction(async (tx) => {
    await tx.execute(sql`
      INSERT INTO timesheet_approvals (id, employee_id, ay, karar, ozet, icerik, itiraz, device_id, ip)
      VALUES (${randomUUID()}, ${emp.id}, ${body.ay}, ${body.karar}, ${body.ozet}, ${icerik}, ${body.itiraz ?? null},
              ${ctx.deviceId}, ${ctx.ip}::inet)`);
    await audit(tx, emp.id, body.karar === "ONAY" ? "PUANTAJ_ONAY" : "PUANTAJ_ITIRAZ", `employee:${emp.id}`, {
      ay: body.ay,
      ozet: body.ozet,
      ...(body.itiraz ? { itiraz: body.itiraz } : {}),
    });
  });
  return timesheetStatus(db, emp, body.ay, now);
}

/** Bir önceki ay (YYYY-AA). */
export function previousMonth(ay: string): string {
  const [y, m] = ay.split("-").map(Number) as [number, number];
  return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, "0")}`;
}

/** Ay sonundan bu kadar gün sonra hatırlatılır (çevrimdışı bilgisayarların kayıtları ve düzeltmeler gelsin). */
export const REMINDER_DAY = 3;

/**
 * Önceki ayın puantajını hiç karara bağlamamış aktif çalışanlar (ayın REMINDER_DAY'inden itibaren). Karar
 * masaüstünden verilir: yalnızca o ay bitmeden SyncHUB'ı kurmuş (cihazı kayıtlı) ve o ay işte olan çalışanlar.
 * Bildirim anahtarı (puantaj:AY) kişi ve ay başına bir kez gönderilmesini sağlar.
 */
export async function pendingTimesheetReminders(db: Db, now: Date): Promise<{ id: string; ay: string; dil: "tr" | "en" }[]> {
  const people = await queryRows<{ id: string; saat_dilimi: string; dil: "tr" | "en" | null }>(db, sql`
    SELECT e.id, e.saat_dilimi, p.dil FROM employees e LEFT JOIN employee_preferences p ON p.employee_id = e.id WHERE e.aktif`);
  const aday = people.flatMap((p) => {
    const bugun = businessDayOf(now, p.saat_dilimi);
    if (Number(bugun.slice(8, 10)) < REMINDER_DAY) return [];
    return [{ id: p.id, ay: previousMonth(bugun.slice(0, 7)), dil: p.dil ?? ("tr" as const) }];
  });
  if (aday.length === 0) return [];
  const uygun = new Set(
    (
      await queryRows<{ k: string }>(db, sql`
        SELECT a.id::text || ':' || a.ay AS k
        FROM unnest(${sql.param(aday.map((a) => a.id))}::uuid[], ${sql.param(aday.map((a) => a.ay))}::text[]) AS a(id, ay)
        JOIN employees e ON e.id = a.id
        WHERE (e.ise_giris IS NULL OR e.ise_giris < (a.ay || '-01')::date + interval '1 month')
          -- Karar masaüstünden verilir: serbest uzmanın ve uygulaması silinmiş olanın hatırlatması olmaz.
          AND e.calisma_turu = 'TAM_ZAMANLI'
          AND EXISTS (SELECT 1 FROM devices d WHERE d.employee_id = a.id AND d.silinme_zamani IS NULL
                        AND (d.kayit_zamani AT TIME ZONE e.saat_dilimi)::date < (a.ay || '-01')::date + interval '1 month')
          AND NOT EXISTS (SELECT 1 FROM timesheet_approvals t WHERE t.employee_id = a.id AND t.ay = a.ay)
          AND NOT EXISTS (SELECT 1 FROM notifications n WHERE n.alici_id = a.id AND n.anahtar = 'puantaj:' || a.ay)`)
    ).map((r) => r.k),
  );
  return aday.filter((a) => uygun.has(`${a.id}:${a.ay}`));
}
