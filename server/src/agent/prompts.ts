/**
 * Ajanın açması gereken pencereler (sabah planı, akşam raporu). Şartname v2 → Sabah planı ve akşam
 * raporu → Tetikleyiciler. Kararı sunucu verir: iş günü, saat dilimi, tatil/izin, mesai ve planın
 * durumu burada bilinir; ajan kural içermez.
 *
 * PLAN: o iş gününün ilk LOGON, UNLOCK ya da WAKE olayı ve plan girilmemiş.
 * RAPOR: mesai bitişinden sonra 15 dakikadan uzun süren bir kilitten dönüş (UNLOCK) ve rapor onaylanmamış.
 *   (Mesai sonrası LOGOFF/SLEEP'te çalışan bilgisayar başında olmadığı için rapor ertesi sabah, plan
 *   penceresinden önce gösterilir: PlanResponse.kapanmamis_rapor.)
 * Tatil, izin, raporlu gün ve hafta tatilinde pencere açılmaz.
 */
import { sql } from "drizzle-orm";
import type { AgentEventType } from "@gtts/api";
import { queryRows, type Db } from "../db/client.js";
import { contains } from "../compute/intervals.js";
import { loadDayCalendar, loadEmployee } from "../compute/recompute.js";
import { businessDayOf, businessDayWindow } from "../compute/tz.js";

export const REPORT_LOCK_MIN_MS = 15 * 60 * 1000;
const NO_WORK = new Set(["TATIL", "IZIN", "RAPORLU", "HAFTA_TATILI"]);
const OPENING = new Set<AgentEventType>(["LOGON", "UNLOCK", "WAKE"]);

export interface WindowPrompt {
  tur: "PLAN" | "RAPOR";
  tarih: string;
}

export async function windowPrompts(
  db: Db,
  employeeId: string,
  deviceId: string,
  accepted: readonly { tip: AgentEventType; cihaz_zamani: string }[],
  now = new Date(),
): Promise<WindowPrompt[]> {
  const emp = await loadEmployee(db, employeeId);
  if (!emp) return [];
  const tarih = businessDayOf(now, emp.saatDilimi);
  const window = businessDayWindow(tarih, emp.saatDilimi);
  // Yalnızca bugünün olayları (kuyrukta bekleyip geç gelen eski olaylar pencere açtırmaz).
  const events = accepted
    .map((e) => ({ tip: e.tip, zaman: new Date(e.cihaz_zamani) }))
    .filter((e) => contains(window, e.zaman) && e.zaman <= new Date(now.getTime() + 5 * 60_000))
    .sort((a, b) => a.zaman.getTime() - b.zaman.getTime());
  if (events.length === 0) return [];

  const { calendar } = await loadDayCalendar(db, emp, tarih, window);
  if (NO_WORK.has(calendar.gunDurumu)) return [];
  const [plan] = await queryRows<{ plan_zamani: Date | null; onaylandi: boolean }>(
    db,
    sql`SELECT plan_zamani, onaylandi FROM daily_plans WHERE employee_id = ${employeeId} AND is_gunu = ${tarih}::date`,
  );
  if (plan?.onaylandi) return [];
  const prompts: WindowPrompt[] = [];

  const opening = events.find((e) => OPENING.has(e.tip));
  if (opening && !plan?.plan_zamani) {
    const [earlier] = await queryRows<{ n: number }>(
      db,
      sql`SELECT count(*)::int AS n FROM agent_events
          WHERE employee_id = ${employeeId} AND tip IN ('LOGON','UNLOCK','WAKE')
            AND cihaz_zamani >= ${window.baslangic.toISOString()} AND cihaz_zamani < ${opening.zaman.toISOString()}`,
    );
    if (earlier?.n === 0) prompts.push({ tur: "PLAN", tarih });
  }

  const mesaiBitis = calendar.mesai?.bitis;
  if (mesaiBitis) {
    for (const u of events.filter((e) => e.tip === "UNLOCK" && e.zaman >= mesaiBitis)) {
      const [prev] = await queryRows<{ tip: string; zaman: Date }>(
        db,
        sql`SELECT tip, cihaz_zamani AS zaman FROM agent_events
            WHERE device_id = ${deviceId} AND tip IN ('LOCK','UNLOCK') AND cihaz_zamani < ${u.zaman.toISOString()}
            ORDER BY cihaz_zamani DESC LIMIT 1`,
      );
      if (prev?.tip === "LOCK" && u.zaman.getTime() - prev.zaman.getTime() > REPORT_LOCK_MIN_MS) {
        prompts.push({ tur: "RAPOR", tarih });
        break;
      }
    }
  }
  return prompts;
}
