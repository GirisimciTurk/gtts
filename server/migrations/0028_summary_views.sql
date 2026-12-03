-- Günlük özetler (GET /summaries) · şartname v2 → Kim neyi görür: geliş/çıkış ekip arkadaşına ve ofis
-- müdürüne de açıktır, mesai toplamları ve süreler değildir. Raporlu gün yalnızca "izinli" görünür.
--
-- Tablo (kendisi ve yönetici zinciri, bütün kolonlar) ve mesai_ozetleri (İK, mesai kolonları) yanında,
-- canlı durumu görebilenler için yalnızca geliş, çıkış, ofis ve gün durumu.
CREATE VIEW gelis_cikis_ozetleri WITH (security_barrier) AS
SELECT employee_id, is_gunu, gelis, cikis, tahmini_cikis, ofis,
       CASE WHEN gun_durumu = 'RAPORLU' THEN 'IZIN' ELSE gun_durumu END AS gun_durumu
FROM daily_summaries
WHERE gtts_izleyen() IS NOT NULL AND gtts_canli_gorur(gtts_izleyen(), employee_id);

GRANT SELECT ON gelis_cikis_ozetleri TO gtts_kullanici;
