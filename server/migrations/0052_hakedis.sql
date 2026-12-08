-- SynergyHub 6. aşama: hakediş ve muhasebe aktarımı (src/payouts.ts, src/routes/payouts.ts).
--
-- Ödeme profili (muhasebe tutar): ülke (TR, DE, US), ödeme para birimi; serbest uzmanda saatlik ücret, belge türü
-- (TR: e-Serbest Meslek Makbuzu ya da e-Arşiv; DE: AB ters ibraz faturası; US: W-8BEN ya da W-9/1099-NEC dökümü)
-- ve vergi kaydının (mükellefiyet) muhasebece doğrulandığı gün. Vergi numarası tutulmaz: belgeyi muhasebe kendi
-- sisteminde keser; burada yalnızca "doğrulandı" bilgisi vardır.
--
-- Ay sonu (payout_runs): muhasebe ayın kurlarını (1 USD = ? EUR, ? TRY) girer ve hakedişi kesinleştirir. Kalemler:
--   SAAT          serbest uzmanın onaylanan beyanı (süre × saatlik ücret, sözleşme para biriminde)
--   STORY_POINT   tamamlanan kart (Başarı Puanı defterindeki KART kalemi): 5 USD/SP
--   KUPA          alınan kupa (defterdeki KUPA ve BILGELIK kalemi): kupa puanı × 0,50 USD (100 puan = 50 USD)
--   ACIK_GOREV    teslimi onaylanan Açık Görev ilanının ödülü (ilanın para biriminde; teslim fikri mülkiyet devri ister)
--   BASARI_ODULU  Günün Yıldızı, Haftanın En İyisi ve aylık kademe (USD)
-- Kesim, ayın son günüdür (kişinin saat diliminde); daha önce ödenmemiş her kalem girer. Kalem bir kez ödenir.
-- Tam zamanlının kalemleri bordroya performans primi olarak gider (saat kalemi yoktur: maaşlıdır). Serbest uzman
-- vergi kaydı doğrulanmadan, ödeme profili ya da saat kalemi için saatlik ücreti yokken ödenmez: hakedişi
-- bekletilir, kalemleri ödenmiş sayılmaz ve sonraki ayın hakedişine devreder. Kesinleşen ay değişmez.

CREATE TABLE payment_profiles (
    employee_id        uuid PRIMARY KEY REFERENCES employees(id),
    ulke               text NOT NULL CHECK (ulke IN ('TR', 'DE', 'US')),
    para_birimi        text NOT NULL CHECK (para_birimi IN ('USD', 'EUR', 'TRY')),
    saatlik_ucret      numeric(10, 2) CHECK (saatlik_ucret > 0 AND saatlik_ucret <= 10000),
    belge_turu         text CHECK (belge_turu IN ('E_SMM', 'E_ARSIV', 'REVERSE_CHARGE', 'W8BEN', 'W9_1099NEC')),
    vergi_kaydi_tarihi date,
    vergi_kaydi_dogrulayan uuid REFERENCES employees(id),
    guncelleyen        uuid NOT NULL REFERENCES employees(id),
    guncelleme         timestamptz NOT NULL DEFAULT now(),
    CHECK ((vergi_kaydi_tarihi IS NULL) = (vergi_kaydi_dogrulayan IS NULL)),
    CHECK (belge_turu IS NULL
           OR (ulke = 'TR' AND belge_turu IN ('E_SMM', 'E_ARSIV'))
           OR (ulke = 'DE' AND belge_turu = 'REVERSE_CHARGE')
           OR (ulke = 'US' AND belge_turu IN ('W8BEN', 'W9_1099NEC')))
);

CREATE TABLE payout_runs (
    ay               date PRIMARY KEY CHECK (extract(day FROM ay) = 1),
    -- Kur: 1 USD kaç EUR, kaç TRY.
    kur_eur          numeric(12, 6) NOT NULL CHECK (kur_eur > 0),
    kur_try          numeric(12, 6) NOT NULL CHECK (kur_try > 0),
    kesinlestiren_id uuid NOT NULL REFERENCES employees(id),
    zaman            timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE payouts (
    id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    ay              date NOT NULL REFERENCES payout_runs(ay),
    employee_id     uuid NOT NULL REFERENCES employees(id),
    calisma_turu    text NOT NULL CHECK (calisma_turu IN ('TAM_ZAMANLI', 'SERBEST')),
    -- Tam zamanlıda bordroya performans primi, serbest uzmanda faturalı hizmet bedeli.
    odeme_turu      text NOT NULL CHECK (odeme_turu IN ('PERFORMANS_PRIMI', 'HIZMET_BEDELI')),
    ulke            text,
    belge_turu      text,
    para_birimi     text NOT NULL CHECK (para_birimi IN ('USD', 'EUR', 'TRY')),
    toplam          numeric(14, 2) NOT NULL CHECK (toplam >= 0),
    durum           text NOT NULL CHECK (durum IN ('ODENECEK', 'BORDRO', 'BEKLETILDI')),
    bekletme_nedeni text CHECK (bekletme_nedeni IN ('ODEME_PROFILI_YOK', 'VERGI_KAYDI_YOK', 'SAATLIK_UCRET_YOK')),
    UNIQUE (ay, employee_id),
    CHECK ((durum = 'BEKLETILDI') = (bekletme_nedeni IS NOT NULL)),
    CHECK ((durum = 'BORDRO') = (odeme_turu = 'PERFORMANS_PRIMI'))
);
CREATE INDEX payouts_kisi ON payouts (employee_id, ay DESC);

CREATE TABLE payout_lines (
    id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    payout_id    uuid NOT NULL REFERENCES payouts(id),
    employee_id  uuid NOT NULL REFERENCES employees(id),
    kalem        text NOT NULL CHECK (kalem IN ('SAAT', 'STORY_POINT', 'KUPA', 'ACIK_GOREV', 'BASARI_ODULU')),
    -- Beyan, kart, kupa, ilan ya da ödül.
    kaynak_id    uuid NOT NULL,
    -- Kalemin günü (beyanın onayı, kartın tamamlanması, kupanın alınması, ödül dönemi).
    gun          date NOT NULL,
    aciklama     text NOT NULL DEFAULT '',
    -- Saat, story point, kupa puanı ya da 1.
    miktar       numeric(12, 2) NOT NULL CHECK (miktar > 0),
    birim_tutar  numeric(12, 4) NOT NULL CHECK (birim_tutar >= 0),
    tutar        numeric(14, 2) NOT NULL CHECK (tutar >= 0),
    para_birimi  text NOT NULL CHECK (para_birimi IN ('USD', 'EUR', 'TRY')),
    -- Hakedişin para biriminde (ayın kuruyla).
    odeme_tutari numeric(14, 2) NOT NULL CHECK (odeme_tutari >= 0),
    -- Bekletilen hakedişin kalemi ödenmiş sayılmaz; sonraki aya devreder.
    bekletildi   boolean NOT NULL
);
CREATE UNIQUE INDEX payout_lines_kaynak ON payout_lines (kalem, kaynak_id) WHERE NOT bekletildi;
CREATE INDEX payout_lines_hakedis ON payout_lines (payout_id);
CREATE INDEX payout_lines_kisi ON payout_lines (employee_id);

GRANT SELECT, INSERT ON payment_profiles, payout_runs, payouts, payout_lines TO gtts_app;
GRANT UPDATE (ulke, para_birimi, saatlik_ucret, belge_turu, vergi_kaydi_tarihi, vergi_kaydi_dogrulayan, guncelleyen, guncelleme)
    ON payment_profiles TO gtts_app;
ALTER TABLE payment_profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE payout_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE payouts ENABLE ROW LEVEL SECURITY;
ALTER TABLE payout_lines ENABLE ROW LEVEL SECURITY;
CREATE POLICY sistem ON payment_profiles TO gtts_app USING (true) WITH CHECK (true);
CREATE POLICY sistem ON payout_runs TO gtts_app USING (true) WITH CHECK (true);
CREATE POLICY sistem ON payouts TO gtts_app USING (true) WITH CHECK (true);
CREATE POLICY sistem ON payout_lines TO gtts_app USING (true) WITH CHECK (true);
-- CRM ekranı: kişi kendi profilini ve hakedişini görür; şirket geneli muhasebe ve İK'dadır (uygulama denetler).
GRANT SELECT ON payment_profiles, payout_runs, payouts, payout_lines TO gtts_kullanici;
CREATE POLICY kullanici ON payment_profiles FOR SELECT TO gtts_kullanici USING (employee_id = gtts_izleyen() OR gtts_ik());
CREATE POLICY kullanici ON payout_runs FOR SELECT TO gtts_kullanici USING (true);
CREATE POLICY kullanici ON payouts FOR SELECT TO gtts_kullanici USING (employee_id = gtts_izleyen() OR gtts_ik());
CREATE POLICY kullanici ON payout_lines FOR SELECT TO gtts_kullanici USING (employee_id = gtts_izleyen() OR gtts_ik());

-- Kişi bazında imha (src/destruction/person.ts): profili, hakedişleri ve kalemleri silinir (yasal saklama süresi
-- dolmadan kişi imha edilmez). Doğrulayan, güncelleyen ve kesinleştiren başkasının kaydında kalır.
CREATE POLICY imha ON payment_profiles TO gtts_imha USING (true) WITH CHECK (true);
CREATE POLICY imha ON payout_runs TO gtts_imha USING (true) WITH CHECK (true);
CREATE POLICY imha ON payouts TO gtts_imha USING (true) WITH CHECK (true);
CREATE POLICY imha ON payout_lines TO gtts_imha USING (true) WITH CHECK (true);
GRANT SELECT, DELETE ON payment_profiles, payouts, payout_lines TO gtts_imha;

-- Hakediş kesinleşince serbest uzmana bildirilir (ödenecek tutar ya da bekletme nedeni).
ALTER TABLE notifications DROP CONSTRAINT notifications_tur_check;
ALTER TABLE notifications ADD CONSTRAINT notifications_tur_check
    CHECK (tur IN ('ISTISNA', 'TATIL_TAKVIMI', 'TOPLANTI', 'GOREV', 'SORUN_BILDIRIMI', 'PUANTAJ', 'TAKDIR', 'SORU', 'BEYAN', 'BASARI',
                   'HAKEDIS'));
