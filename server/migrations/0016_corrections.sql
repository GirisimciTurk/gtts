-- Düzeltme talepleri · şartname v2 → Akşam raporu (5: "Onaydan sonra yapılacak değişiklikler düzeltme
-- talebiyle yapılır"), Değişmezlik ("Düzeltmeler ayrı kayıt olarak eklenir"), Onay kuyruğu.
--
-- Türler: SINIFLANDIRMA (aralık → toplantı/mola/diğer), GOREV (aralık → görev), SAHA (bildirimsiz saha
-- aralığı, onayda onaylı saha günü açılır), MESAI (geliş/çıkış; hesaplama onaylı son düzeltmeyi esas alır).
-- Onaylanan düzeltme ayrı kayıt olarak eklenir; ham veri değişmez.

ALTER TABLE corrections ADD COLUMN tur text NOT NULL CHECK (tur IN ('SINIFLANDIRMA','GOREV','SAHA','MESAI'));
CREATE INDEX corrections_bekleyen ON corrections (employee_id) WHERE durum = 'BEKLIYOR';
CREATE INDEX corrections_gun ON corrections (employee_id, is_gunu) WHERE durum = 'ONAYLANDI';

ALTER TABLE classifications DROP CONSTRAINT classifications_kaynak_check;
ALTER TABLE classifications ADD CONSTRAINT classifications_kaynak_check
    CHECK (kaynak IN ('MOLA_PENCERESI','AKSAM_RAPORU','OGLE_KURALI','DUZELTME'));

-- Düzeltme talebini çalışan ve yönetici zinciri görür (şartname: "çalışan ve onaylayan yönetici").
GRANT SELECT ON corrections TO gtts_kullanici;
ALTER TABLE corrections ENABLE ROW LEVEL SECURITY;
CREATE POLICY sistem ON corrections TO gtts_app USING (true) WITH CHECK (true);
CREATE POLICY kullanici ON corrections FOR SELECT TO gtts_kullanici
    USING (employee_id = gtts_izleyen() OR gtts_yonetir(gtts_izleyen(), employee_id, is_gunu));
