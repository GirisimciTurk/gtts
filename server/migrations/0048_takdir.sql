-- SynergyHub 2. aşama: takdir jetonları ve kupalar (src/routes/recognitions.ts).
--
-- Her çalışan (tam zamanlı ya da serbest uzman) haftada 5 takdir jetonu harcar: her jeton bir iş
-- arkadaşına bir kupadır ve gerekçe yazılır. Kişiden kişiye kupalar: SORUN_COZME (+10), INOVASYON (+15),
-- KRIZ (kriz kurtarma, +25). Sistemin verdiği kupalar sonraki aşamalardadır: BILGELIK (Soru Sor yanıtı,
-- +15), MERAK (Haftanın Merak Sorusu, +10), SINERJI (kahve eşleştirici, +10); bunlarda veren yoktur ve
-- `kaynak` aynı olayın iki kez ödüllendirilmesini önler.
--
-- Hafta: verenin saat dilimiyle pazartesi başlar (`hafta` o pazartesinin tarihi). Kupalar şirket içi
-- akışta herkese görünür. İK uygunsuz bir kupayı gerekçesiyle gizler: akıştan ve puanlardan düşer,
-- verenin haftalık hakkı geri gelmez. Satır silinmez; değişiklik denetim kaydına yazılır.

CREATE TABLE recognitions (
    id          uuid PRIMARY KEY,
    alan_id     uuid NOT NULL REFERENCES employees(id),
    veren_id    uuid REFERENCES employees(id),
    kupa        text NOT NULL CHECK (kupa IN ('SORUN_COZME', 'INOVASYON', 'KRIZ', 'BILGELIK', 'MERAK', 'SINERJI')),
    puan        smallint NOT NULL CHECK (puan BETWEEN 1 AND 100),
    mesaj       text NOT NULL CHECK (char_length(mesaj) BETWEEN 1 AND 500),
    hafta       date NOT NULL CHECK (extract(isodow FROM hafta) = 1),
    -- Sistem kupasının olayı (ör. "soru:<id>"); kişiden kişiye kupada boş.
    kaynak      text CHECK (char_length(kaynak) <= 200),
    zaman       timestamptz NOT NULL DEFAULT now(),
    gizlenme    timestamptz,
    gizleyen    uuid REFERENCES employees(id),
    gizleme_gerekcesi text CHECK (char_length(gizleme_gerekcesi) BETWEEN 1 AND 500),
    CHECK (veren_id IS DISTINCT FROM alan_id),
    CHECK ((veren_id IS NULL) = (kupa IN ('BILGELIK', 'MERAK', 'SINERJI'))),
    CHECK ((veren_id IS NULL) = (kaynak IS NOT NULL)),
    CHECK ((gizlenme IS NULL) = (gizleyen IS NULL) AND (gizlenme IS NULL) = (gizleme_gerekcesi IS NULL))
);
CREATE INDEX recognitions_zaman ON recognitions (zaman DESC, id DESC);
CREATE INDEX recognitions_alan ON recognitions (alan_id, zaman DESC);
CREATE INDEX recognitions_veren_hafta ON recognitions (veren_id, hafta);
CREATE UNIQUE INDEX recognitions_sistem_tekil ON recognitions (alan_id, kupa, kaynak) WHERE kaynak IS NOT NULL;

GRANT SELECT, INSERT ON recognitions TO gtts_app;
GRANT UPDATE (gizlenme, gizleyen, gizleme_gerekcesi) ON recognitions TO gtts_app;
ALTER TABLE recognitions ENABLE ROW LEVEL SECURITY;
CREATE POLICY sistem ON recognitions TO gtts_app USING (true) WITH CHECK (true);
-- CRM ekranı: şirket içi akış herkese açıktır; gizlenen kupayı İK, veren ve alan görür.
GRANT SELECT ON recognitions TO gtts_kullanici;
CREATE POLICY kullanici ON recognitions FOR SELECT TO gtts_kullanici
    USING (gizlenme IS NULL OR gtts_ik() OR alan_id = gtts_izleyen() OR veren_id = gtts_izleyen());

-- Kişi bazında imha (src/destruction/person.ts): aldığı kupalar silinir; verdikleri alanın kaydıdır, kalır.
CREATE POLICY imha ON recognitions TO gtts_imha USING (true) WITH CHECK (true);
GRANT SELECT, DELETE ON recognitions TO gtts_imha;

-- Kupayı alana bildirim (panel ve masaüstü).
ALTER TABLE notifications DROP CONSTRAINT notifications_tur_check;
ALTER TABLE notifications ADD CONSTRAINT notifications_tur_check
    CHECK (tur IN ('ISTISNA', 'TATIL_TAKVIMI', 'TOPLANTI', 'GOREV', 'SORUN_BILDIRIMI', 'PUANTAJ', 'TAKDIR'));
