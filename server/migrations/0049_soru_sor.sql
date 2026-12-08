-- SynergyHub 3. aşama: Soru Sor (src/routes/questions.ts).
--
-- "Aptalca soru yoktur, sorulmamış soru vardır." Herkes adıyla ya da anonim soru sorar, herkes adıyla
-- yanıtlar. Soran en aydınlatıcı yanıtı seçer; yanıtlayana Bilgelik Kupası (+15) gider (recognitions,
-- kaynak "soru:<id>"). Seçim bir kez yapılır, kendi yanıtı seçilmez.
--
-- Anonim soru: soranın kimliği hiçbir yerde tutulmaz (soran_id boş; denetim kaydı yazılmaz; Soru Sor
-- rotalarında istek günlüğü kapalı, IP kaydedilmez). Sorana bir kez rastgele bir anahtar verilir; yalnızca
-- SHA-256 özeti saklanır. Soran anahtarla yanıtları görür ve yanıt seçer. Sistem yöneticisi de soranı
-- bulamaz; anahtarı kaybeden soruyu sahiplenemez.
--
-- Haftanın Merak Sorusu (tur MERAK): İK bir hafta (pazartesi, İstanbul takvimi) için yayımlar; o haftanın
-- başında herkese açılır. O hafta içinde yanıtlayan herkese Merak Puanı (+10) bir kez verilir
-- (kaynak "merak:<id>"). Merak sorusunda yanıt seçilmez.
--
-- İK uygunsuz soruyu ya da yanıtı gerekçesiyle gizler; gizleneni İK ve yazan görür. Satırlar silinmez.

CREATE TABLE questions (
    id          uuid PRIMARY KEY,
    tur         text NOT NULL CHECK (tur IN ('SORU', 'MERAK')),
    baslik      text NOT NULL CHECK (char_length(baslik) BETWEEN 5 AND 200),
    metin       text NOT NULL CHECK (char_length(metin) <= 4000),
    anonim      boolean NOT NULL DEFAULT false,
    -- Adıyla sorulan soruda soran; anonim soruda ve imha edilen kişinin sorusunda boş.
    soran_id    uuid REFERENCES employees(id),
    -- Anonim sorunun anahtarının SHA-256 özeti.
    anahtar_ozeti bytea CHECK (octet_length(anahtar_ozeti) = 32),
    -- Merak sorusunun haftası (pazartesi).
    hafta       date CHECK (extract(isodow FROM hafta) = 1),
    zaman       timestamptz NOT NULL DEFAULT now(),
    secilen_yanit_id uuid,
    gizlenme    timestamptz,
    gizleyen    uuid REFERENCES employees(id),
    gizleme_gerekcesi text CHECK (char_length(gizleme_gerekcesi) BETWEEN 1 AND 500),
    CHECK (NOT anonim OR soran_id IS NULL),
    CHECK (anahtar_ozeti IS NULL OR anonim),
    CHECK (tur = 'SORU' OR (NOT anonim AND hafta IS NOT NULL AND secilen_yanit_id IS NULL)),
    CHECK (tur = 'MERAK' OR hafta IS NULL),
    CHECK ((gizlenme IS NULL) = (gizleyen IS NULL) AND (gizlenme IS NULL) = (gizleme_gerekcesi IS NULL))
);
CREATE INDEX questions_zaman ON questions (tur, zaman DESC, id DESC);
CREATE INDEX questions_soran ON questions (soran_id) WHERE soran_id IS NOT NULL;
CREATE UNIQUE INDEX questions_anahtar ON questions (anahtar_ozeti) WHERE anahtar_ozeti IS NOT NULL;
CREATE UNIQUE INDEX questions_merak_hafta ON questions (hafta) WHERE tur = 'MERAK';

CREATE TABLE question_answers (
    id          uuid PRIMARY KEY,
    soru_id     uuid NOT NULL REFERENCES questions(id) ON DELETE CASCADE,
    yazan_id    uuid NOT NULL REFERENCES employees(id),
    metin       text NOT NULL CHECK (char_length(metin) BETWEEN 2 AND 4000),
    zaman       timestamptz NOT NULL DEFAULT now(),
    gizlenme    timestamptz,
    gizleyen    uuid REFERENCES employees(id),
    gizleme_gerekcesi text CHECK (char_length(gizleme_gerekcesi) BETWEEN 1 AND 500),
    CHECK ((gizlenme IS NULL) = (gizleyen IS NULL) AND (gizlenme IS NULL) = (gizleme_gerekcesi IS NULL))
);
CREATE INDEX question_answers_soru ON question_answers (soru_id, zaman);
CREATE INDEX question_answers_yazan ON question_answers (yazan_id);
ALTER TABLE questions ADD FOREIGN KEY (secilen_yanit_id) REFERENCES question_answers(id) ON DELETE SET NULL;

GRANT SELECT, INSERT ON questions, question_answers TO gtts_app;
GRANT UPDATE (secilen_yanit_id, gizlenme, gizleyen, gizleme_gerekcesi) ON questions TO gtts_app;
GRANT UPDATE (gizlenme, gizleyen, gizleme_gerekcesi) ON question_answers TO gtts_app;
ALTER TABLE questions ENABLE ROW LEVEL SECURITY;
ALTER TABLE question_answers ENABLE ROW LEVEL SECURITY;
CREATE POLICY sistem ON questions TO gtts_app USING (true) WITH CHECK (true);
CREATE POLICY sistem ON question_answers TO gtts_app USING (true) WITH CHECK (true);
-- CRM ekranı: sorular ve yanıtlar şirket içinde herkese açıktır. Gizleneni İK ve yazan görür; gelecek
-- haftanın Merak sorusunu yalnızca İK görür. Anonim sorunun anahtar özeti kullanıcı rolüne verilmez.
GRANT SELECT (id, tur, baslik, metin, anonim, soran_id, hafta, zaman, secilen_yanit_id, gizlenme, gizleyen, gizleme_gerekcesi)
    ON questions TO gtts_kullanici;
GRANT SELECT ON question_answers TO gtts_kullanici;
CREATE POLICY kullanici ON questions FOR SELECT TO gtts_kullanici
    USING ((gizlenme IS NULL OR gtts_ik() OR soran_id = gtts_izleyen())
           AND (tur = 'SORU' OR gtts_ik() OR hafta <= date_trunc('week', now() AT TIME ZONE 'Europe/Istanbul')::date));
CREATE POLICY kullanici ON question_answers FOR SELECT TO gtts_kullanici
    USING (gizlenme IS NULL OR gtts_ik() OR yazan_id = gtts_izleyen());

-- Kişi bazında imha (src/destruction/person.ts): yanıtları silinir; adıyla sorduğu sorular başkalarının
-- yanıtlarıyla birlikte kalır ama adsızlaşır (soran_id boşalır).
CREATE POLICY imha ON questions TO gtts_imha USING (true) WITH CHECK (true);
CREATE POLICY imha ON question_answers TO gtts_imha USING (true) WITH CHECK (true);
GRANT SELECT ON questions TO gtts_imha;
GRANT UPDATE (soran_id, anonim) ON questions TO gtts_imha;
GRANT SELECT, DELETE ON question_answers TO gtts_imha;

-- Adıyla sorulan soruya yanıt gelince sorana bildirim.
ALTER TABLE notifications DROP CONSTRAINT notifications_tur_check;
ALTER TABLE notifications ADD CONSTRAINT notifications_tur_check
    CHECK (tur IN ('ISTISNA', 'TATIL_TAKVIMI', 'TOPLANTI', 'GOREV', 'SORUN_BILDIRIMI', 'PUANTAJ', 'TAKDIR', 'SORU'));
