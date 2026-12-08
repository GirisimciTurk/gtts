-- SynergyHub 4. aşama: story point, serbest uzmanın haftalık iş beyanı ve Açık Görev Pazarı (Bounty Board)
-- (src/routes/work.ts, src/routes/tasks.ts).
--
-- Story point görev kartındadır (Fibonacci: 1, 2, 3, 5, 8, 13). Kartın puanını atanan kişi belirlemez.
--
-- "Kart yoksa ödeme yok": serbest uzman çalıştığı süreyi ve teslim ettiği işi kendisine atanmış bir karta
-- beyan eder; izleme yoktur, beyan esastır (0047_calisma_turu.sql). Kart ve hafta başına bir beyan; taslakta
-- toplanır, hafta gönderilince Pod Liderinin onayına düşer: kişinin yönetici zinciri, Açık Görev Pazarı
-- kartında ilanı yayımlayan. Onaylanan beyan değişmez (tetikleyici) ve hakedişe girer. Teslim beyanı fikri
-- mülkiyet devri onayı ister (metnin sürümü ve onay anı saklanır); onaylanan teslim kartı tamamlar ve
-- kartın story point'ini beyana kilitler. Bir kartın teslimi bir kez onaylanır.
--
-- Açık Görev Pazarı: Pod Lideri acil ya da ek işi ödül, story point ve son tarihle yayımlar; serbest uzman
-- üstlenince kendisine görev kartı açılır (task_id). Teslimi onaylanınca Açık Görev Kupası (+20) verilir.

ALTER TABLE tasks ADD COLUMN story_point smallint CHECK (story_point IN (1, 2, 3, 5, 8, 13));

CREATE TABLE bounties (
    id            uuid PRIMARY KEY,
    baslik        text NOT NULL CHECK (char_length(baslik) BETWEEN 5 AND 200),
    aciklama      text NOT NULL DEFAULT '' CHECK (char_length(aciklama) <= 4000),
    story_point   smallint NOT NULL CHECK (story_point IN (1, 2, 3, 5, 8, 13)),
    -- Ek ücret (ödül), ilanın para biriminde.
    odul          numeric(12, 2) NOT NULL CHECK (odul >= 0 AND odul <= 100000),
    para_birimi   text NOT NULL CHECK (para_birimi IN ('USD', 'EUR', 'TRY')),
    son_tarih     date,
    yayimlayan_id uuid NOT NULL REFERENCES employees(id),
    zaman         timestamptz NOT NULL DEFAULT now(),
    -- Üstlenen serbest uzman (imha edilen kişide boşalır) ve onun için açılan görev kartı. Üstlenen vazgeçerse
    -- kart iptal edilir, ilan yeniden açılır.
    alan_id       uuid REFERENCES employees(id),
    alinma_zamani timestamptz,
    task_id       uuid UNIQUE REFERENCES tasks(id),
    iptal_zamani  timestamptz,
    CHECK ((task_id IS NULL) = (alinma_zamani IS NULL)),
    CHECK (alan_id IS NULL OR task_id IS NOT NULL)
);
CREATE INDEX bounties_acik ON bounties (zaman DESC) WHERE task_id IS NULL AND iptal_zamani IS NULL;
CREATE INDEX bounties_alan ON bounties (alan_id) WHERE alan_id IS NOT NULL;
CREATE INDEX bounties_yayimlayan ON bounties (yayimlayan_id);

CREATE TABLE work_declarations (
    id              uuid PRIMARY KEY,
    employee_id     uuid NOT NULL REFERENCES employees(id),
    task_id         uuid NOT NULL REFERENCES tasks(id),
    -- Çalışılan hafta (pazartesi, çalışanın saat diliminde).
    hafta           date NOT NULL CHECK (extract(isodow FROM hafta) = 1),
    dakika          integer NOT NULL CHECK (dakika BETWEEN 0 AND 10080),
    teslim          boolean NOT NULL DEFAULT false,
    not_metni       text NOT NULL DEFAULT '' CHECK (char_length(not_metni) <= 1000),
    ip_devri_surum  text CHECK (char_length(ip_devri_surum) BETWEEN 1 AND 40),
    ip_devri_zamani timestamptz,
    -- Onaylanan teslimde kartın o anki story point'i.
    story_point     smallint CHECK (story_point IN (1, 2, 3, 5, 8, 13)),
    durum           text NOT NULL DEFAULT 'TASLAK' CHECK (durum IN ('TASLAK', 'BEKLIYOR', 'ONAYLANDI', 'REDDEDILDI')),
    gonderme_zamani timestamptz,
    karar_veren_id  uuid REFERENCES employees(id),
    karar_zamani    timestamptz,
    red_gerekcesi   text CHECK (char_length(red_gerekcesi) BETWEEN 1 AND 500),
    guncelleme      timestamptz NOT NULL DEFAULT now(),
    UNIQUE (employee_id, task_id, hafta),
    CHECK (dakika > 0 OR teslim),
    CHECK (teslim = (ip_devri_surum IS NOT NULL) AND teslim = (ip_devri_zamani IS NOT NULL)),
    CHECK ((durum = 'TASLAK') = (gonderme_zamani IS NULL)),
    CHECK ((durum IN ('ONAYLANDI', 'REDDEDILDI')) = (karar_veren_id IS NOT NULL) AND (karar_veren_id IS NULL) = (karar_zamani IS NULL)),
    CHECK ((durum = 'REDDEDILDI') = (red_gerekcesi IS NOT NULL)),
    CHECK (story_point IS NULL OR (teslim AND durum = 'ONAYLANDI')),
    CHECK (karar_veren_id IS DISTINCT FROM employee_id)
);
CREATE UNIQUE INDEX work_declarations_teslim ON work_declarations (task_id) WHERE teslim AND durum IN ('BEKLIYOR', 'ONAYLANDI');
CREATE INDEX work_declarations_bekleyen ON work_declarations (gonderme_zamani) WHERE durum = 'BEKLIYOR';
CREATE INDEX work_declarations_gorev ON work_declarations (task_id);

-- Onaylanan beyan hakedişe girer: değişmez (uygulama da siler; onaylananı silmez).
CREATE FUNCTION gtts_beyan_degismez() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF OLD.durum = 'ONAYLANDI' THEN
        RAISE EXCEPTION 'Onaylanan iş beyanı değişmez (%)', OLD.id USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER work_declarations_degismez BEFORE UPDATE ON work_declarations
    FOR EACH ROW EXECUTE FUNCTION gtts_beyan_degismez();

GRANT SELECT, INSERT ON bounties, work_declarations TO gtts_app;
GRANT UPDATE (alan_id, alinma_zamani, task_id, iptal_zamani) ON bounties TO gtts_app;
GRANT UPDATE (dakika, teslim, not_metni, ip_devri_surum, ip_devri_zamani, story_point, durum, gonderme_zamani,
              karar_veren_id, karar_zamani, red_gerekcesi, guncelleme) ON work_declarations TO gtts_app;
GRANT DELETE ON work_declarations TO gtts_app;
ALTER TABLE bounties ENABLE ROW LEVEL SECURITY;
ALTER TABLE work_declarations ENABLE ROW LEVEL SECURITY;
CREATE POLICY sistem ON bounties TO gtts_app USING (true) WITH CHECK (true);
CREATE POLICY sistem ON work_declarations TO gtts_app USING (true) WITH CHECK (true);
-- CRM ekranı: ilanlar şirket içinde herkese açıktır. Beyanı kişinin kendisi, yönetici zinciri ve (Açık Görev
-- kartında) ilanı yayımlayan görür.
GRANT SELECT ON bounties, work_declarations TO gtts_kullanici;
CREATE POLICY kullanici ON bounties FOR SELECT TO gtts_kullanici USING (true);
CREATE POLICY kullanici ON work_declarations FOR SELECT TO gtts_kullanici USING (
    employee_id = gtts_izleyen()
    OR gtts_yonetir(gtts_izleyen(), employee_id, current_date)
    OR EXISTS (SELECT 1 FROM bounties b WHERE b.task_id = work_declarations.task_id AND b.yayimlayan_id = gtts_izleyen()));

-- Kişi bazında imha (src/destruction/person.ts): beyanları silinir; üstlendiği ilan şirket kaydı olarak kalır,
-- üstlenen boşalır (kart da kalır). Yayımladığı ilanlar ve verdiği kararlar başkalarının kaydıdır, kalır.
CREATE POLICY imha ON bounties TO gtts_imha USING (true) WITH CHECK (true);
CREATE POLICY imha ON work_declarations TO gtts_imha USING (true) WITH CHECK (true);
GRANT SELECT ON bounties TO gtts_imha;
GRANT UPDATE (alan_id) ON bounties TO gtts_imha;
GRANT SELECT, DELETE ON work_declarations TO gtts_imha;

-- Açık Görev Kupası: teslimi onaylanan ilan için sistemin verdiği kupa (kaynak "bounty:<id>").
ALTER TABLE recognitions DROP CONSTRAINT recognitions_kupa_check;
ALTER TABLE recognitions ADD CONSTRAINT recognitions_kupa_check
    CHECK (kupa IN ('SORUN_COZME', 'INOVASYON', 'KRIZ', 'BILGELIK', 'MERAK', 'SINERJI', 'ACIK_GOREV'));
ALTER TABLE recognitions DROP CONSTRAINT recognitions_check1;
ALTER TABLE recognitions ADD CONSTRAINT recognitions_sistem_kupasi
    CHECK ((veren_id IS NULL) = (kupa IN ('BILGELIK', 'MERAK', 'SINERJI', 'ACIK_GOREV')));

-- İş beyanı: gönderilen hafta Pod Liderine, ret serbest uzmana bildirilir.
ALTER TABLE notifications DROP CONSTRAINT notifications_tur_check;
ALTER TABLE notifications ADD CONSTRAINT notifications_tur_check
    CHECK (tur IN ('ISTISNA', 'TATIL_TAKVIMI', 'TOPLANTI', 'GOREV', 'SORUN_BILDIRIMI', 'PUANTAJ', 'TAKDIR', 'SORU', 'BEYAN'));
