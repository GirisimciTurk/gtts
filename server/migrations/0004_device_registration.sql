-- Cihaz kaydı · şartname v2 → Masaüstü ajanı → Kimlik ve dağıtım

-- Kayıt sırasında ajanın bildirdiği bilgisayar adı (yönetim ekranında cihazı tanımak için)
-- ve cihaz sertifikasının bitişi (yenileme hatırlatması için).
ALTER TABLE devices
    ADD COLUMN cihaz_adi text CHECK (char_length(cihaz_adi) <= 100),
    ADD COLUMN sertifika_bitis timestamptz;

CREATE UNIQUE INDEX devices_parmakizi ON devices (sertifika_parmakizi);
CREATE INDEX devices_calisan ON devices (employee_id) WHERE aktif;
