-- Sabah planı, akşam raporu ve saha bildirimi · şartname v2 → Sabah planı ve akşam raporu

-- Sabah planı gün kapanmadan yeniden seçilebilir: planlı kalemler değiştirilir.
GRANT DELETE ON daily_plan_items TO gtts_app;

-- Akşam raporunda yapılan dağıtım ve sınıflandırmalar raporu kapatan istekle ilişkilenir.
ALTER TABLE allocations ADD COLUMN kaynak text NOT NULL DEFAULT 'AKSAM_RAPORU'
    CHECK (kaynak IN ('AKSAM_RAPORU','DUZELTME'));

CREATE INDEX field_days_calisan_aralik ON field_days USING gist (employee_id, planlanan);
CREATE INDEX daily_plans_onaysiz ON daily_plans (employee_id, is_gunu) WHERE NOT onaylandi;
