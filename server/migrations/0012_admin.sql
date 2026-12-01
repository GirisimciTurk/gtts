-- Cihaz sertifikası yenileme, cihaz ve ofis yönetimi · şartname v2 → Güvenlik → Denetim kaydı;
-- Roller → Sistem yöneticisi ("kişi verisine erişim yok; yalnızca ayarlar, cihazlar ve sistem sağlığı").

-- Yenilemenin yanıtı ajana ulaşmazsa ajan eski sertifikayla devam edebilsin: bir önceki parmak izi
-- bir sonraki yenilemeye kadar geçerlidir.
ALTER TABLE devices
    ADD COLUMN onceki_parmakizi text,
    ADD COLUMN devre_disi_zamani timestamptz,
    ADD COLUMN devre_disi_gerekce text;

-- Yönetim değişikliklerinin denetim kaydı (kim, ne yaptı, neye, ne zaman). Yalnızca eklenir.
CREATE TABLE audit_log (
    id       bigserial PRIMARY KEY,
    yapan    uuid NOT NULL,
    islem    text NOT NULL,
    hedef    text NOT NULL,
    ayrinti  jsonb,
    zaman    timestamptz NOT NULL DEFAULT now()
);
GRANT SELECT, INSERT ON audit_log TO gtts_app;
GRANT USAGE, SELECT ON SEQUENCE audit_log_id_seq TO gtts_app;
GRANT UPDATE (onceki_parmakizi, devre_disi_zamani, devre_disi_gerekce) ON devices TO gtts_app;
