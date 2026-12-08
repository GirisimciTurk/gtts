/**
 * Anlık bildirim üretimi (günlük hesaplama işinin her turunda). Şartname v2 → Günlük istisnalar;
 * Resmi tatil takvimi. Kanallar: CRM bildirim listesi ve ajanın tepsi bildirimi (bkz. routes/notifications).
 *
 * - İstisnalar çalışanın en yakın yöneticisine (ve o yöneticinin etkin vekillerine) gider: çalışanın
 *   ekibinden yukarı doğru, yöneticisi tanımlı ve çalışanın kendisi olmayan ilk birim. Zincirin
 *   üstüne gitmez (genel müdüre her geç gelme gitmesin).
 * - Anlık türler: geç gelme, plan yok, farklı ağ, ajan durdurma, günlük 11 saat, yıllık fazla çalışma.
 *   Gün sonunda belli olanlar (erken çıkma, tahmini çıkış, 60 dk açıklanmamış) ekranda kalır.
 * - Yasal sınırlar (günlük 11 saat, yıllık fazla çalışma) İK'ya da gider. İK, son 90 günde CRM
 *   token'ında İK rolüyle görülen kişilerdir.
 * - Onaylanmamış tatil takvimi İK'ya haftada bir hatırlatılır.
 * Aynı olay bir alıcıya bir kez gider; yalnızca bugün (çalışanın iş günü) değerlendirilir.
 */
import { pendingTimesheetReminders } from "../timesheet.js";
import { sql } from "drizzle-orm";
import type { ExceptionType } from "@gtts/api";
import { queryRows, rowsOf, type Db, type Exec } from "../db/client.js";
import { businessDayOf } from "../compute/tz.js";
import { employeeDayExceptions } from "../compute/day-exceptions.js";
import { YEARLY_LIMIT_SN, type DayException } from "../compute/exceptions.js";
import { reminders } from "../routes/holidays.js";

export const NOTIFY_TYPES: ReadonlySet<ExceptionType> = new Set([
  "GEC_GELME",
  "PLAN_YOK",
  "FARKLI_AG",
  "AJAN_DURDURMA",
  "MOLA_ASIMI",
  "GUNLUK_SINIR",
  "YILLIK_TAVAN",
]);
/** İK'ya da giden türler (yasal sınırlar). */
export const HR_NOTIFY_TYPES: ReadonlySet<ExceptionType> = new Set(["GUNLUK_SINIR", "YILLIK_TAVAN"]);
export const RETENTION_DAYS = 90;
export const HR_ROLE_TTL_DAYS = 90;

interface NewNotification {
  alici: string;
  tur: "ISTISNA" | "TATIL_TAKVIMI" | "PUANTAJ";
  anahtar: string;
  baslik: string;
  govde: string;
  baglanti: Record<string, unknown>;
}

const hhmm = (d: Date | null, tz: string) =>
  d ? new Intl.DateTimeFormat("tr-TR", { timeZone: tz, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(d) : "";
const sure = (sn: number) => `${Math.floor(sn / 3600)} sa ${Math.floor((sn % 3600) / 60)} dk`;

/** İstisnanın bildirim metni. */
export function exceptionText(e: DayException, ad: string, tz: string): { baslik: string; govde: string } {
  switch (e.tur) {
    case "GEC_GELME":
      return {
        baslik: `Geç gelme: ${ad}`,
        govde: e.gerceklesen
          ? `Beklenen ${hhmm(e.beklenen, tz)}, geliş ${hhmm(e.gerceklesen, tz)}`
          : `Beklenen ${hhmm(e.beklenen, tz)}; henüz gelmedi`,
      };
    case "PLAN_YOK":
      return { baslik: `Plan yok: ${ad}`, govde: "Saat 11:00'e kadar sabah planı girilmedi" };
    case "FARKLI_AG":
      return { baslik: `Farklı ağ: ${ad}`, govde: `${e.deger ?? 0} olay ofis ağı dışından geldi; bugün saha günü değil` };
    case "AJAN_DURDURMA":
      return { baslik: `Ajan durduruldu: ${ad}`, govde: "Çalışma süresi ajanı bugün durduruldu" };
    case "MOLA_ASIMI":
      return { baslik: `Mola hakkı aşıldı: ${ad}`, govde: `Bugünkü mola ${sure(e.deger ?? 0)} (hak ${sure(e.esik ?? 0)})` };
    case "GUNLUK_SINIR":
      return { baslik: `Günlük 11 saat aşıldı: ${ad}`, govde: `Bugünkü net çalışma ${sure(e.deger ?? 0)}` };
    case "YILLIK_TAVAN":
      return (e.esik ?? 0) >= YEARLY_LIMIT_SN
        ? { baslik: `Yıllık fazla çalışma sınırı aşıldı: ${ad}`, govde: `Bu yıl ${Math.floor((e.deger ?? 0) / 3600)} saat (sınır 270 saat)` }
        : { baslik: `Yıllık fazla çalışma ön uyarısı: ${ad}`, govde: `Bu yıl ${Math.floor((e.deger ?? 0) / 3600)} saat (ön uyarı 220, sınır 270 saat)` };
    default:
      return { baslik: `${e.tur}: ${ad}`, govde: "" };
  }
}

/** ISO hafta anahtarı (ör. 2026-W49): tatil hatırlatması haftada bir. */
function isoWeek(d: Date): string {
  const t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const day = t.getUTCDay() || 7;
  t.setUTCDate(t.getUTCDate() + 4 - day);
  const yearStart = Date.UTC(t.getUTCFullYear(), 0, 1);
  const week = Math.ceil(((t.getTime() - yearStart) / 86_400_000 + 1) / 7);
  return `${t.getUTCFullYear()}-W${String(week).padStart(2, "0")}`;
}

/** Çalışanın en yakın yöneticisi ve o yöneticinin etkin vekilleri (aktif olanlar). */
export async function managersOf(db: Exec, employeeId: string, tarih: string, now: Date): Promise<string[]> {
  const rows = await rowsOf<{ id: string }>(
    db,
    sql`WITH RECURSIVE zincir AS (
          SELECT u.id, u.ust_birim_id, u.yonetici_id
          FROM unit_memberships m JOIN org_units u ON u.id = m.unit_id
          WHERE m.employee_id = ${employeeId} AND m.baslangic <= ${tarih}::date AND (m.bitis IS NULL OR m.bitis > ${tarih}::date)
          UNION
          SELECT u.id, u.ust_birim_id, u.yonetici_id
          FROM org_units u JOIN zincir z ON u.id = z.ust_birim_id
          WHERE z.yonetici_id IS NULL OR z.yonetici_id = ${employeeId}
        ),
        yonetici AS (
          SELECT DISTINCT yonetici_id AS id FROM zincir WHERE yonetici_id IS NOT NULL AND yonetici_id <> ${employeeId}
        )
        SELECT e.id FROM employees e
        WHERE e.aktif AND e.id <> ${employeeId} AND (
          e.id IN (SELECT id FROM yonetici)
          OR e.id IN (SELECT vekil_id FROM delegations
                      WHERE veren_id IN (SELECT id FROM yonetici) AND iptal_zamani IS NULL
                        AND baslangic <= ${now.toISOString()}::timestamptz AND bitis > ${now.toISOString()}::timestamptz))`,
  );
  return rows.map((r) => r.id);
}

async function hrRecipients(db: Db, now: Date): Promise<string[]> {
  const rows = await queryRows<{ id: string }>(
    db,
    sql`SELECT id FROM employees
        WHERE aktif AND ik_rolu_goruldu > ${now.toISOString()}::timestamptz - make_interval(days => ${HR_ROLE_TTL_DAYS})`,
  );
  return rows.map((r) => r.id);
}

async function insert(db: Db, list: NewNotification[]): Promise<number> {
  let n = 0;
  for (const b of list) {
    const res = await db.execute(sql`
      INSERT INTO notifications (alici_id, tur, anahtar, baslik, govde, baglanti)
      VALUES (${b.alici}, ${b.tur}, ${b.anahtar}, ${b.baslik.slice(0, 200)}, ${b.govde.slice(0, 1000)}, ${JSON.stringify(b.baglanti)}::jsonb)
      ON CONFLICT (alici_id, anahtar) DO NOTHING`);
    n += res.rowCount ?? 0;
  }
  return n;
}

export interface NotifyResult {
  olusan: number;
  silinen: number;
  hatali: number;
}

export async function generateNotifications(db: Db, now: Date, onError?: (err: unknown, employeeId: string) => void): Promise<NotifyResult> {
  const silinen = await db.execute(sql`
    DELETE FROM notifications WHERE olusturma < ${now.toISOString()}::timestamptz - make_interval(days => ${RETENTION_DAYS})`);
  const ik = await hrRecipients(db, now);
  const people = await queryRows<{ id: string; ad: string; saat_dilimi: string }>(
    db,
    sql`SELECT id, coalesce(ad_soyad, crm_personel_id) AS ad, saat_dilimi FROM employees WHERE aktif ORDER BY 2, id`,
  );

  let olusan = 0;
  let hatali = 0;
  for (const p of people) {
    try {
      const tarih = businessDayOf(now, p.saat_dilimi);
      const yoneticiler = await managersOf(db, p.id, tarih, now);
      const ikAlicilar = ik.filter((i) => i !== p.id && !yoneticiler.includes(i));
      if (yoneticiler.length === 0 && ikAlicilar.length === 0) continue;
      const list = ((await employeeDayExceptions(db, p.id, tarih, now)) ?? []).filter((e) => NOTIFY_TYPES.has(e.tur));
      const out: NewNotification[] = [];
      for (const e of list) {
        const { baslik, govde } = exceptionText(e, p.ad, p.saat_dilimi);
        const anahtar =
          e.tur === "YILLIK_TAVAN" ? `istisna:${p.id}:${tarih.slice(0, 4)}:YILLIK_TAVAN:${e.esik}` : `istisna:${p.id}:${tarih}:${e.tur}`;
        const alicilar = HR_NOTIFY_TYPES.has(e.tur) ? [...yoneticiler, ...ikAlicilar] : yoneticiler;
        for (const alici of alicilar) {
          out.push({ alici, tur: "ISTISNA", anahtar, baslik, govde, baglanti: { ekran: "istisnalar", tarih, employee_id: p.id, istisna: e.tur } });
        }
      }
      olusan += await insert(db, out);
    } catch (err) {
      hatali++;
      onError?.(err, p.id);
    }
  }

  if (ik.length > 0) {
    const hafta = isoWeek(now);
    const out: NewNotification[] = [];
    for (const r of await reminders(db, now)) {
      for (const alici of ik) {
        out.push({
          alici,
          tur: "TATIL_TAKVIMI",
          anahtar: `tatil:${r.yil}:${r.ulke}:${hafta}`,
          baslik: "Tatil takvimi onay bekliyor",
          govde: r.mesaj,
          baglanti: { ekran: "tatil-takvimi", yil: r.yil, ulke: r.ulke },
        });
      }
    }
    olusan += await insert(db, out);
  }
  // Ay bitti, puantaj karara bağlanmadı: çalışanın kendisine (ayın 3'ünden itibaren, kişi ve ay başına bir kez).
  const puantaj = await pendingTimesheetReminders(db, now);
  olusan += await insert(
    db,
    puantaj.map((p) => {
      const ayAdi = new Intl.DateTimeFormat(p.dil === "en" ? "en-GB" : "tr-TR", { month: "long", year: "numeric", timeZone: "UTC" }).format(
        new Date(`${p.ay}-15T00:00:00Z`),
      );
      return {
        alici: p.id,
        tur: "PUANTAJ" as const,
        anahtar: `puantaj:${p.ay}`,
        baslik: p.dil === "en" ? `Your ${ayAdi} timesheet is ready` : `${ayAdi} puantajın onay bekliyor`,
        govde:
          p.dil === "en"
            ? "Check the days in the History tab. Approve it if it is correct; if a day is wrong, request a correction or object."
            : "Geçmiş sekmesinde ayın günlerine bak. Doğruysa onayla; yanlış bir gün varsa düzeltme iste ya da itiraz et.",
        baglanti: { ekran: "gecmis", ay: p.ay },
      };
    }),
  );
  return { olusan, silinen: silinen.rowCount ?? 0, hatali };
}
