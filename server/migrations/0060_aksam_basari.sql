-- Akşam raporunda "Bugün ne başardın?" (11 Aralık 2026 kararı): sabah planı gün başında işleri sorar,
-- akşam raporu o gün elde edilen sonuçları somut örneklerle ister. Her öğe bir örnektir. Bu alanı
-- göndermeyen eski istemcilerde ve bu karardan önceki raporlarda NULL kalır.
ALTER TABLE daily_plans ADD COLUMN basarilar text[]
    CHECK (basarilar IS NULL OR (cardinality(basarilar) BETWEEN 1 AND 10 AND array_position(basarilar, NULL) IS NULL));

-- Ekip kartları: rapordaki diğer notlarla aynı görünürlük (kendisi, ekip arkadaşları, yönetici zinciri).
CREATE OR REPLACE VIEW plan_kartlari WITH (security_barrier) AS
SELECT p.employee_id, p.is_gunu, p.plan_notu, p.yarin_notu,
       p.plan_zamani IS NOT NULL AS plan_girildi, p.rapor_zamani IS NOT NULL AS rapor_girildi,
       i.task_id, t.baslik AS gorev_basligi, t.durum AS gorev_durumu, t.olusturan_id AS gorev_atayan,
       i.planli, i.durum, i.bloke_nedeni, p.basarilar
FROM daily_plans p
LEFT JOIN daily_plan_items i ON i.plan_id = p.id
LEFT JOIN tasks t ON t.id = i.task_id
WHERE gtts_izleyen() IS NOT NULL AND (
    p.employee_id = gtts_izleyen()
    OR gtts_ekip_arkadasi(gtts_izleyen(), p.employee_id, p.is_gunu)
    OR gtts_yonetir(gtts_izleyen(), p.employee_id, p.is_gunu));
