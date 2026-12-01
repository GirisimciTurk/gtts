-- Eklerin kalıcı silinmesi · şartname v2 → Sınırlar ve KVKK: "Yanlışlıkla kişisel bir dosya yüklendiyse,
-- kalıcı silme yalnızca İK onayı ve ayrı bir imha hesabıyla yapılabilir. Her silme için bir imha
-- tutanağı üretilir. … depo, nesne kilidinin yönetişim (governance) modunda çalışır."
--
-- İK imha emrini (onay) uygulama üzerinden verir. Silmeyi uygulama yapmaz: ayrı imha hesabıyla
-- (veritabanında gtts_imha, depoda kilidi aşma yetkili anahtar) çalışan araç
-- (server/dist/tools/attachment-destroy.js) dosyanın bütün sürümlerini siler, eki IMHA'ya çevirir
-- ve tutanağı yazar. Uygulama hesabının kilitli nesneyi silme yetkisi yoktur.

CREATE TABLE attachment_destructions (
    id            uuid PRIMARY KEY,
    attachment_id uuid NOT NULL REFERENCES attachments(id),
    talep_eden    uuid NOT NULL REFERENCES employees(id),
    gerekce       text NOT NULL CHECK (char_length(gerekce) BETWEEN 1 AND 1000),
    onay_zamani   timestamptz NOT NULL DEFAULT now(),
    durum         text NOT NULL DEFAULT 'ONAYLANDI' CHECK (durum IN ('ONAYLANDI', 'TAMAMLANDI')),
    imha_zamani   timestamptz,
    tutanak       jsonb
);
CREATE UNIQUE INDEX attachment_destructions_tek ON attachment_destructions (attachment_id);

GRANT SELECT, INSERT ON attachment_destructions TO gtts_app;

-- İmha hesabı: emri okur, eki IMHA'ya çevirir, tutanağı ve denetim kaydını yazar.
GRANT SELECT, UPDATE (durum, imha_zamani, tutanak) ON attachment_destructions TO gtts_imha;
GRANT SELECT, UPDATE (durum) ON attachments TO gtts_imha;
GRANT SELECT ON employees TO gtts_imha;
GRANT INSERT ON audit_log TO gtts_imha;
GRANT USAGE, SELECT ON SEQUENCE audit_log_id_seq TO gtts_imha;
CREATE POLICY imha ON attachments TO gtts_imha USING (true) WITH CHECK (true);
