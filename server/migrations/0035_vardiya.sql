-- Vardiya ve esnek mesai · 2026-12-04.
--
-- Vardiya şablonu: adı ve saatleri (gece vardiyası gece yarısını geçebilir, ama iş günü 05:00'te
-- başladığından başlangıç 05:00'ten önce, gece yarısını geçen bitiş 05:00'ten sonra olamaz).
-- Vardiya ataması kişinin bir gününü belirler: şablon verilmişse o günün mesaisi şablonun saatleridir
-- (hafta tatili de olsa çalışma günü sayılır); şablon boşsa (NULL) o gün çalışma beklenmez. Ataması
-- olmayan gün kişinin varsayılan mesaisine (mesai saatleri, çalışma günleri) göre hesaplanır.
--
-- Esnek mesai: beklenen süre aynı kalır, ama geç gelme ve erken çıkma istisnası üretilmez.

CREATE TABLE shift_templates (
    id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    ad         text NOT NULL UNIQUE CHECK (char_length(ad) BETWEEN 1 AND 60),
    baslangic  time NOT NULL CHECK (baslangic >= '05:00'),
    bitis      time NOT NULL,
    aktif      boolean NOT NULL DEFAULT true,
    CHECK (bitis <> baslangic),
    CHECK (bitis > baslangic OR bitis <= '05:00')
);

CREATE TABLE shift_assignments (
    employee_id  uuid NOT NULL REFERENCES employees(id),
    tarih        date NOT NULL,
    shift_id     uuid REFERENCES shift_templates(id),
    atayan       uuid REFERENCES employees(id),
    zaman        timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (employee_id, tarih)
);

ALTER TABLE employees ADD COLUMN esnek_mesai boolean NOT NULL DEFAULT false;

ALTER TABLE shift_templates ENABLE ROW LEVEL SECURITY;
ALTER TABLE shift_assignments ENABLE ROW LEVEL SECURITY;
CREATE POLICY uygulama ON shift_templates TO gtts_app USING (true) WITH CHECK (true);
CREATE POLICY uygulama ON shift_assignments TO gtts_app USING (true) WITH CHECK (true);
CREATE POLICY imha ON shift_assignments TO gtts_imha USING (true) WITH CHECK (true);
-- Gün hesabı izleyen bağlamında da çalışır: kişi kendi vardiyasını, yöneticisi ve İK ekibininkini görür.
CREATE POLICY kullanici ON shift_templates FOR SELECT TO gtts_kullanici USING (true);
CREATE POLICY kullanici ON shift_assignments FOR SELECT TO gtts_kullanici
    USING (employee_id = gtts_izleyen() OR gtts_ik() OR gtts_yonetir(gtts_izleyen(), employee_id, tarih));
GRANT SELECT, INSERT, UPDATE, DELETE ON shift_templates, shift_assignments TO gtts_app;
GRANT SELECT ON shift_templates, shift_assignments TO gtts_kullanici;
GRANT SELECT, DELETE ON shift_assignments TO gtts_imha;
-- Şablon kişi verisi taşımaz; imha rolü yalnızca okuyabilsin diye politika (kapsam testi her tabloya ister).
CREATE POLICY imha ON shift_templates TO gtts_imha USING (true);
GRANT SELECT ON shift_templates TO gtts_imha;
