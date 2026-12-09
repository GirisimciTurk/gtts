-- Dış pazarlamacı (kullanıcı kararı, 9 Aralık 2026), 1. aşama: çalışma türü, iş kataloğu ve eşleştirme.
--
-- Şirket dışından çalışan pazarlamacı, şirkete getirdiği satışın tahsilatından komisyon alır. Kararlar:
--   - Satışı pazarlamacı panelden bildirir; tahsil edilen tutarı muhasebe girer (CRM aktarımı yok).
--   - Komisyon tahsilatın yüzdesidir; oran işin türüne (katalogdaki iş) göre değişir. Para gelmeden komisyon doğmaz.
--   - Pazarlamacı satabileceği işlere eşlenir; satış ilanları ve satışın iç ekibe bağlanması sonraki aşamalardadır.
--   - Müşteriyi ilk kaydeden pazarlamacı 90 gün korunur (2. aşama).
--
-- Çalışma türü PAZARLAMACI: serbest uzman gibi izlenmez (masaüstü ajanı, mesai, mola, vardiya, izin, günlük hesap,
-- istisna, puantaj yok) ve hizmet bedelini faturalar. Şirket içi ekranlara giremez: oturumu yalnızca kendi alanına,
-- Hakedişim'e, Hesabım'a ve bildirimlere açılır; şirket içi yetkileri etkisizdir (src/auth/user-token.ts).
-- Topluluk özelliklerine (kupa, Başarı Puanı, Soru Sor, Kahve Ruleti, Demo Day, Açık Görev) katılmaz, görev kartı
-- atanmaz. Katalog, eşleştirme ve satış onayı PAZARLAMA yetkisiyledir (şirket geneli).

ALTER TABLE employees DROP CONSTRAINT employees_calisma_turu_check;
ALTER TABLE employees ADD CONSTRAINT employees_calisma_turu_check CHECK (calisma_turu IN ('TAM_ZAMANLI', 'SERBEST', 'PAZARLAMACI'));

-- Satılan işler kataloğu: iş (hizmet ya da ürün), tanıtımı, komisyon oranı ve işi yapan birim. Oran değişikliği
-- yalnızca sonraki satışları etkiler: onaylanan satış oranı kendine kilitler (2. aşama). Kullanılmayan iş
-- silinmez, pasifleştirilir.
CREATE TABLE sales_offerings (
    id             uuid PRIMARY KEY,
    ad             text NOT NULL CHECK (char_length(ad) BETWEEN 3 AND 120),
    aciklama       text NOT NULL DEFAULT '' CHECK (char_length(aciklama) <= 4000),
    -- Tahsilatın yüzdesi.
    komisyon_orani numeric(5, 2) NOT NULL CHECK (komisyon_orani > 0 AND komisyon_orani <= 100),
    -- İşi yapan birim (satış onaylanınca varsayılan olarak bu birime bağlanır).
    birim_id       uuid REFERENCES org_units(id),
    aktif          boolean NOT NULL DEFAULT true,
    olusturan_id   uuid NOT NULL REFERENCES employees(id),
    zaman          timestamptz NOT NULL DEFAULT now(),
    guncelleme     timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX sales_offerings_ad ON sales_offerings (lower(ad));

-- Pazarlamacı yalnızca eşlendiği işleri görür ve satar.
CREATE TABLE marketer_offerings (
    employee_id uuid NOT NULL REFERENCES employees(id),
    offering_id uuid NOT NULL REFERENCES sales_offerings(id),
    atayan_id   uuid NOT NULL REFERENCES employees(id),
    zaman       timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (employee_id, offering_id)
);
CREATE INDEX marketer_offerings_is ON marketer_offerings (offering_id);

GRANT SELECT, INSERT ON sales_offerings, marketer_offerings TO gtts_app;
GRANT UPDATE (ad, aciklama, komisyon_orani, birim_id, aktif, guncelleme) ON sales_offerings TO gtts_app;
GRANT DELETE ON marketer_offerings TO gtts_app;
ALTER TABLE sales_offerings ENABLE ROW LEVEL SECURITY;
ALTER TABLE marketer_offerings ENABLE ROW LEVEL SECURITY;
CREATE POLICY sistem ON sales_offerings TO gtts_app USING (true) WITH CHECK (true);
CREATE POLICY sistem ON marketer_offerings TO gtts_app USING (true) WITH CHECK (true);

-- Kişi bazında imha (src/destruction/person.ts): eşleşmeleri silinir; katalog şirket kaydıdır, kalır.
CREATE POLICY imha ON sales_offerings TO gtts_imha USING (true) WITH CHECK (true);
CREATE POLICY imha ON marketer_offerings TO gtts_imha USING (true) WITH CHECK (true);
GRANT SELECT, DELETE ON marketer_offerings TO gtts_imha;

-- Pazarlama bildirimleri: eşleştirme, satış kararı, tahsilat, ilanlar.
ALTER TABLE notifications DROP CONSTRAINT notifications_tur_check;
ALTER TABLE notifications ADD CONSTRAINT notifications_tur_check
    CHECK (tur IN ('ISTISNA', 'TATIL_TAKVIMI', 'TOPLANTI', 'GOREV', 'SORUN_BILDIRIMI', 'PUANTAJ', 'TAKDIR', 'SORU', 'BEYAN', 'BASARI',
                   'HAKEDIS', 'KAHVE', 'DEMO_DAY', 'PAZARLAMA'));

INSERT INTO permission_templates (ad, aciklama, yetkiler) VALUES
  ('Pazarlama yöneticisi', 'İş kataloğu, pazarlamacı eşleştirme, satış onayı ve satış ilanları', ARRAY['PAZARLAMA']);
