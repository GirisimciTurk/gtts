-- Günlük hesaplama, "Benim günüm" ve "Canlı durum" · şartname v2 → Zaman hesaplama kuralları

-- Personel kartındaki ofis (CRM'e eklenecek alanlardan). Öğle arası penceresi ve ofis müdürünün
-- canlı durum kapsamı buradan okunur; cihazın ofisi (devices.office_id) ağ doğrulaması için kalır.
ALTER TABLE employees ADD COLUMN office_id smallint REFERENCES offices(id);

-- Ofis müdürü: kendi ofisindeki herkesin yalnızca canlı durumunu ve geliş/çıkışını görür.
ALTER TABLE offices ADD COLUMN mudur_id uuid REFERENCES employees(id);

-- Günlük özete yeni kolonlar: DİĞER kategorisi ve hesaplamanın yapıldığı an.
ALTER TABLE daily_summaries
    ADD COLUMN diger_sn int,
    ADD COLUMN hesaplama_zamani timestamptz NOT NULL DEFAULT now();

-- Yeniden hesaplanacak günler. Ajan olayları, düzeltmeler, sınıflandırmalar ve dağıtımlar
-- ilgili günü buraya yazar; hesaplama işi gün kapandıktan sonra işler. `eklenme` her yeni
-- yazımda güncellenir; iş yalnızca okuduğu `eklenme` değerine sahip satırı siler, böylece
-- işlenirken gelen değişiklik kaybolmaz.
CREATE TABLE recompute_queue (
    employee_id uuid NOT NULL REFERENCES employees(id),
    is_gunu     date NOT NULL,
    eklenme     timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (employee_id, is_gunu)
);

-- Hesaplama girdileri çalışan + zaman aralığıyla okunur.
CREATE INDEX timer_events_calisan_zaman ON timer_events (employee_id, cihaz_zamani);
CREATE INDEX classifications_calisan_aralik ON classifications USING gist (employee_id, aralik);
CREATE INDEX allocations_calisan_gun ON allocations (employee_id, is_gunu);
CREATE INDEX field_days_calisan ON field_days (employee_id) WHERE durum = 'ONAYLANDI';
CREATE INDEX leave_requests_calisan ON leave_requests (employee_id) WHERE durum IN ('ONAYLANDI', 'BEKLIYOR');
CREATE INDEX unit_memberships_birim ON unit_memberships (unit_id);
CREATE INDEX org_units_ust ON org_units (ust_birim_id);
CREATE INDEX time_entries_calisan_gun ON time_entries (employee_id, is_gunu);

GRANT SELECT, INSERT, UPDATE, DELETE ON recompute_queue TO gtts_app;
