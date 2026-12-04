/**
 * Vardiya atamaları (0035_vardiya.sql). Atanmış gün kişinin varsayılan mesaisinin yerine geçer: şablonlu
 * atamada o günün mesaisi şablonun saatleridir ve gün çalışma günüdür; şablonsuz atamada çalışma beklenmez.
 */
import { sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import type { EmployeeCalendar } from "./calendar.js";
import { isoWeekday } from "./tz.js";

type Executor = Pick<Db, "execute">;

/** O günün vardiyası; null: vardiya izni (çalışma yok). */
export type ShiftDay = { baslangic: string; bitis: string } | null;

/** Aralıktaki atamalar: tarih → vardiya. Ataması olmayan gün haritada yoktur. */
export async function loadShifts(db: Executor, employeeId: string, ilk: string, son: string): Promise<Map<string, ShiftDay>> {
  const { rows } = await db.execute<{ tarih: string; baslangic: string | null; bitis: string | null }>(sql`
    SELECT a.tarih::text AS tarih, to_char(t.baslangic, 'HH24:MI') AS baslangic, to_char(t.bitis, 'HH24:MI') AS bitis
    FROM shift_assignments a LEFT JOIN shift_templates t ON t.id = a.shift_id
    WHERE a.employee_id = ${employeeId} AND a.tarih BETWEEN ${ilk}::date AND ${son}::date`);
  return new Map(rows.map((r) => [r.tarih, toShift(r)]));
}

/** Şablonu olan atama o günün mesaisidir; şablonsuz atama vardiya iznidir. */
function toShift(r: { baslangic: string | null; bitis: string | null }): ShiftDay {
  return r.baslangic && r.bitis ? { baslangic: r.baslangic, bitis: r.bitis } : null;
}

/** Birden çok kişinin birer günlük ataması, tek sorguyla: kişi kimliği → vardiya. Ataması olmayan kişi haritada yoktur. */
export async function loadShiftsForDays(
  db: Executor,
  days: readonly { employeeId: string; tarih: string }[],
): Promise<Map<string, ShiftDay>> {
  if (days.length === 0) return new Map();
  const { rows } = await db.execute<{ employee_id: string; baslangic: string | null; bitis: string | null }>(sql`
    SELECT w.id::text AS employee_id, to_char(t.baslangic, 'HH24:MI') AS baslangic, to_char(t.bitis, 'HH24:MI') AS bitis
    FROM unnest(${sql.param(days.map((d) => d.employeeId))}::uuid[], ${sql.param(days.map((d) => d.tarih))}::date[]) AS w(id, tarih)
    JOIN shift_assignments a ON a.employee_id = w.id AND a.tarih = w.tarih
    LEFT JOIN shift_templates t ON t.id = a.shift_id`);
  return new Map(rows.map((r) => [r.employee_id, toShift(r)]));
}

/** Kişinin o günkü takvimi: vardiya ataması varsa mesai ve çalışma günü ondan gelir. */
export function withShift<T extends EmployeeCalendar>(emp: T, tarih: string, shift: ShiftDay | undefined): T {
  if (shift === undefined) return emp;
  const gun = isoWeekday(tarih);
  const digerGunler = emp.calismaGunleri.filter((g) => g !== gun);
  return shift === null
    ? { ...emp, calismaGunleri: digerGunler }
    : { ...emp, mesaiBaslangic: shift.baslangic, mesaiBitis: shift.bitis, calismaGunleri: [...digerGunler, gun] };
}

/** Tek gün için: vardiyası uygulanmış takvim. */
export async function employeeForDay<T extends EmployeeCalendar & { id: string }>(db: Executor, emp: T, tarih: string): Promise<T> {
  return withShift(emp, tarih, (await loadShifts(db, emp.id, tarih, tarih)).get(tarih));
}
