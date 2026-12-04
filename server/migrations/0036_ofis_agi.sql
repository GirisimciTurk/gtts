-- Ofis ağı önerileri · 2026-12-04: ofis kartında ağ geçidi adresini elle bulmak zor olduğundan sunucu,
-- ofise bağlı cihazların ofis listesinde olmayan ağ geçitlerini gün başına bir satır olarak tutar. Panel
-- yalnızca son 30 günde en az 3 farklı çalışanın gördüğü adresleri önerir (ev ağı öneriye düşmez); kişi
-- adı gösterilmez, yalnızca sayı. Satırlar 30 gün sonra silinir (jobs/daily-compute.ts). Kişi imhasında
-- kişinin satırları da silinir (destruction/person.ts).

CREATE TABLE office_network_sightings (
    office_id    smallint NOT NULL REFERENCES offices(id) ON DELETE CASCADE,
    mac          macaddr NOT NULL,
    employee_id  uuid NOT NULL REFERENCES employees(id),
    gun          date NOT NULL,
    PRIMARY KEY (office_id, mac, employee_id, gun)
);
CREATE INDEX office_network_sightings_gun ON office_network_sightings (gun);

ALTER TABLE office_network_sightings ENABLE ROW LEVEL SECURITY;
CREATE POLICY uygulama ON office_network_sightings TO gtts_app USING (true) WITH CHECK (true);
CREATE POLICY imha ON office_network_sightings TO gtts_imha USING (true) WITH CHECK (true);
GRANT SELECT, INSERT, DELETE ON office_network_sightings TO gtts_app;
GRANT SELECT, DELETE ON office_network_sightings TO gtts_imha;
