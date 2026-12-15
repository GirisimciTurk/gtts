/**
 * Pausing and resuming tracking by the person themselves (tray "Takibi duraklat", status card in EKYP). It uses the
 * same overrides as "Günü kapat" and "Güne başla": the agent stops collecting when it next reads its settings (at
 * once when the tray asked), and the server drops events of the paused time either way. The day is not closed.
 */
import { sql } from "drizzle-orm";
import { personalWindows, type EmployeeRow } from "./compute/recompute.js";
import { addDays, businessDayOf } from "./compute/tz.js";
import { queryRows, type Db } from "./db/client.js";

export async function setTracking(db: Db, emp: EmployeeRow, on: boolean, deviceId: string | null, now = new Date()): Promise<Date> {
  const gun = businessDayOf(now, emp.saatDilimi);
  const [row] = await queryRows<{ zaman: Date }>(db, sql`
    INSERT INTO collection_overrides (employee_id, is_gunu, tur, device_id)
    VALUES (${emp.id}, ${gun}::date, ${on ? "BASLAT" : "KAPAT"}, ${deviceId}) RETURNING zaman`);
  return row!.zaman;
}

/** Is the person's computer collecting now (work window, pause, "Güne başla"). */
export async function trackingOn(db: Db, emp: EmployeeRow, now: Date): Promise<boolean> {
  const gun = businessDayOf(now, emp.saatDilimi);
  return (await personalWindows(db, emp, addDays(gun, -1), gun)).some((w) => w.baslangic <= now && now < w.bitis);
}
