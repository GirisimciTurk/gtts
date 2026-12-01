-- İzin talep ve onay akışı · şartname v2 → İzin türleri; Yıllık izin bakiyesi; İzin talep ve onay
-- akışı; Raporlu günler.

-- Varsayılan izin türleri (İK değiştirebilir). Tablo boşsa eklenir.
INSERT INTO leave_types (ad, birim, bakiyeden_duser, ozel_nitelikli)
SELECT * FROM (VALUES
    ('Yıllık ücretli izin', 'GUN', true, false),
    ('Yarım gün izin', 'YARIM_GUN', true, false),
    ('Saatlik izin', 'SAAT', false, false),
    ('Mazeret izni', 'GUN', false, false),
    ('Ücretsiz izin', 'GUN', false, false),
    ('Sağlık raporu', 'GUN', false, true)
) AS v (ad, birim, bakiyeden_duser, ozel_nitelikli)
WHERE NOT EXISTS (SELECT 1 FROM leave_types);

ALTER TABLE leave_types ADD COLUMN aktif boolean NOT NULL DEFAULT true;
GRANT SELECT ON leave_types TO gtts_kullanici;

ALTER TABLE leave_requests ADD COLUMN karar_gerekcesi text CHECK (char_length(karar_gerekcesi) <= 500);
GRANT UPDATE (karar_gerekcesi) ON leave_requests TO gtts_app;
CREATE INDEX leave_requests_bekleyen ON leave_requests (employee_id) WHERE durum = 'BEKLIYOR';
CREATE INDEX leave_requests_aralik ON leave_requests USING gist (employee_id, tstzrange(baslangic, bitis));

-- izin_gorunumu: ayrıntı kolonları sona eklenir. Not ve karar gerekçesi raporlu günde yalnızca
-- çalışan ve İK'ya; düşülen gün ve talep zamanı yönetici zincirine de.
CREATE OR REPLACE VIEW izin_gorunumu WITH (security_barrier) AS
WITH k AS (
    SELECT r.*, t.ad AS tur_adi, t.ozel_nitelikli,
           (r.employee_id = gtts_izleyen() OR gtts_ik()) AS tam,
           gtts_yonetir(gtts_izleyen(), r.employee_id, r.baslangic::date) AS yonetici,
           (r.durum = 'ONAYLANDI' OR (r.durum = 'BEKLIYOR' AND t.ozel_nitelikli)) AS etkin
    FROM leave_requests r JOIN leave_types t ON t.id = r.leave_type_id
    WHERE gtts_izleyen() IS NOT NULL
)
SELECT id, employee_id, baslangic, bitis, etkin,
       CASE WHEN tam OR yonetici THEN durum END AS durum,
       CASE WHEN tam OR (yonetici AND NOT ozel_nitelikli) THEN tur_adi END AS tur,
       CASE WHEN tam OR yonetici THEN dusulen_gun END AS dusulen_gun,
       CASE WHEN tam OR (yonetici AND NOT ozel_nitelikli) THEN not_metni END AS not_metni,
       CASE WHEN tam OR yonetici THEN talep_zamani END AS talep_zamani,
       CASE WHEN tam OR (yonetici AND NOT ozel_nitelikli) THEN karar_gerekcesi END AS karar_gerekcesi,
       CASE WHEN tam THEN ozel_nitelikli END AS rapor
FROM k
WHERE tam OR yonetici OR (etkin AND gtts_canli_gorur(gtts_izleyen(), employee_id));
