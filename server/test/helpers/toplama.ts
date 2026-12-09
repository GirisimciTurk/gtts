import type pg from "pg";

/**
 * Olay toplamayı test için bütün günlerde açar. 9 Aralık 2026'dan beri her cihaz (şirket ve kişisel) yalnızca
 * toplama penceresinde (mesaiden 1 saat önce – 2 saat sonra, iş günleri) olay kaydeder; toplama kuralıyla
 * ilgisi olmayan testler olayları istedikleri gün ve saatte gönderebilsin, testin saati ve haftanın günü
 * sonucu değiştirmesin diye [bugün − geri, bugün + ileri] günlerinin başına (yerel 05:00) "Güne başla" yazılır.
 * "Günü kapat" bunun ardından yine toplamayı kapatır. `employeeIds` verilmezse bütün çalışanlar.
 */
export async function openCollection(pool: pg.Pool, employeeIds: readonly string[] | null = null, geri = 400, ileri = 2): Promise<void> {
  await pool.query(
    `INSERT INTO collection_overrides (employee_id, is_gunu, tur, zaman)
     SELECT e.id, d::date, 'BASLAT', (d::date + time '05:00') AT TIME ZONE e.saat_dilimi
     FROM employees e, generate_series(current_date - $2::int, current_date + $3::int, interval '1 day') d
     WHERE $1::uuid[] IS NULL OR e.id = ANY($1::uuid[])`,
    [employeeIds, geri, ileri],
  );
}
