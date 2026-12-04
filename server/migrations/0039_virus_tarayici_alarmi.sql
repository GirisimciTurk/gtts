-- Sağlık denetimi virüs tarayıcısını (ClamAV) da izler: 5 dakikadır PING'e yanıt vermiyorsa alarm.
-- Tarayıcı yokken ek yüklemeleri reddedilir; kapsayıcı ayakta görünse de clamd ölmüş olabilir.
ALTER TABLE system_alarms DROP CONSTRAINT system_alarms_tur_check;
ALTER TABLE system_alarms ADD CONSTRAINT system_alarms_tur_check
    CHECK (tur IN ('OFIS_SESSIZ', 'DEPO_DOLULUK', 'YEDEK', 'VIRUS_TARAYICI'));
