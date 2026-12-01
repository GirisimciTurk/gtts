-- Ajanın çalışan girdileri: mola penceresi, zamanlayıcı, toplantı ve katılımcı önerisi
-- Şartname v2 → API → Ajan; Toplantılar → Ajandan kayıt

-- Sınıflandırma tekrar gönderilirse (ağ kesintisi) çift kayıt olmasın.
ALTER TABLE classifications
    ADD COLUMN event_uuid uuid UNIQUE,
    ADD COLUMN device_id uuid;

-- Ajandan başlatılan toplantı "Toplantı bitti" denene kadar açıktır (bitis NULL). Bitirilmezse
-- hesaplamada başlangıçtan 2 saat sonra bitmiş sayılır (karar: 1 Aralık 2026).
ALTER TABLE calendar_events
    ALTER COLUMN bitis DROP NOT NULL,
    ADD COLUMN olusturan uuid REFERENCES employees(id),
    -- Katılımcının kabul ettiği öneriden oluşan kayıt, düzenleyenin kaydına bağlıdır.
    ADD COLUMN kaynak_toplanti uuid REFERENCES calendar_events(id),
    ADD CONSTRAINT calendar_events_sure CHECK (bitis IS NULL OR bitis > baslangic);
CREATE INDEX calendar_events_kaynak ON calendar_events (kaynak_toplanti) WHERE kaynak_toplanti IS NOT NULL;

-- Toplantı katılımcı önerileri: aynı aralık katılımcının ajanında önerilir, kabul ederse
-- onun kaydına da işlenir.
CREATE TABLE meeting_invites (
    id                uuid PRIMARY KEY,
    calendar_event_id uuid NOT NULL REFERENCES calendar_events(id),
    employee_id       uuid NOT NULL REFERENCES employees(id),
    durum             text NOT NULL DEFAULT 'ONERILDI' CHECK (durum IN ('ONERILDI','KABUL','RED')),
    olusturma_zamani  timestamptz NOT NULL DEFAULT now(),
    karar_zamani      timestamptz,
    UNIQUE (calendar_event_id, employee_id)
);
CREATE INDEX meeting_invites_bekleyen ON meeting_invites (employee_id) WHERE durum = 'ONERILDI';

-- Katılımcı seçiminde isim gösterilebilsin diye CRM'den senkronize edilen ad ve şirket e-postası
-- (EKYP katılımcıları da e-postayla eşlenir).
ALTER TABLE employees
    ADD COLUMN ad_soyad text,
    ADD COLUMN eposta text;
CREATE UNIQUE INDEX employees_eposta ON employees (lower(eposta)) WHERE eposta IS NOT NULL;

GRANT SELECT, INSERT ON meeting_invites TO gtts_app;
GRANT UPDATE (durum, karar_zamani) ON meeting_invites TO gtts_app;
