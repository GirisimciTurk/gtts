-- Dış pazarlamacı (kullanıcı kararı, 9 Aralık 2026), 4. aşama: satış ilanları.
--
--   - PAZARLAMA yetkisi satış ilanı yayımlar: şirkete gelen bir müşteri adayı ya da satılması istenen bir iş. İlan bir işe
--     bağlıysa yalnızca o işe eşlenmiş pazarlamacılar, değilse bütün pazarlamacılar görür.
--   - İlanı tek pazarlamacı üstlenir. Adayın bilgileri (ünvan, yetkili, iletişim) yalnızca üstlenene görünür; ünvan
--     verilmişse aday üstlenenin müşterisi olarak kaydedilir ve 90 gün korunur (başkasının koruması süren adayın ilanı
--     üstlenilemez). Üstlenen vazgeçerse ilan yeniden açılır, aday için başlayan koruma biter.
--   - İlana bağlı satış onaylanınca ilan satılmış sayılır. İsteğe bağlı ilan primi satışın ilk tahsilatıyla hakedişe girer
--     (ILAN_PRIMI kalemi, tahsil günü; src/payouts.ts). Tahsilatsız satış iptal edilirse ilan üstlenende kalır.

CREATE TABLE marketing_listings (
    id               uuid PRIMARY KEY,
    baslik           text NOT NULL CHECK (char_length(baslik) BETWEEN 3 AND 200),
    aciklama         text NOT NULL DEFAULT '' CHECK (char_length(aciklama) <= 4000),
    offering_id      uuid REFERENCES sales_offerings(id),
    -- Müşteri adayı (isteğe bağlı): yalnızca üstlenen ve PAZARLAMA görür.
    musteri_unvan    text CHECK (char_length(musteri_unvan) BETWEEN 2 AND 200),
    yetkili          text NOT NULL DEFAULT '' CHECK (char_length(yetkili) <= 120),
    iletisim         text NOT NULL DEFAULT '' CHECK (char_length(iletisim) <= 200),
    prim             numeric(12, 2) CHECK (prim > 0),
    prim_para_birimi text CHECK (prim_para_birimi IN ('USD', 'EUR', 'TRY')),
    son_tarih        date,
    durum            text NOT NULL DEFAULT 'ACIK' CHECK (durum IN ('ACIK', 'ALINDI', 'SATILDI', 'KAPANDI')),
    alan_id          uuid REFERENCES employees(id),
    alma_zamani      timestamptz,
    -- Üstlenince adaydan oluşan (ya da üstlenenin zaten kayıtlı) müşteri.
    musteri_id       uuid REFERENCES marketing_customers(id),
    satis_id         uuid UNIQUE REFERENCES marketing_sales(id),
    yayimlayan_id    uuid NOT NULL REFERENCES employees(id),
    zaman            timestamptz NOT NULL DEFAULT now(),
    kapanis_zamani   timestamptz,
    CHECK ((prim IS NULL) = (prim_para_birimi IS NULL)),
    CHECK (durum NOT IN ('ALINDI', 'SATILDI') OR (alan_id IS NOT NULL AND alma_zamani IS NOT NULL)),
    CHECK (durum <> 'SATILDI' OR satis_id IS NOT NULL),
    CHECK (durum <> 'KAPANDI' OR kapanis_zamani IS NOT NULL)
);
CREATE INDEX marketing_listings_acik ON marketing_listings (zaman DESC) WHERE durum = 'ACIK';
CREATE INDEX marketing_listings_alan ON marketing_listings (alan_id) WHERE alan_id IS NOT NULL;

-- Satış bildirimi üstlenilen ilana bağlanabilir.
ALTER TABLE marketing_sales ADD COLUMN ilan_id uuid REFERENCES marketing_listings(id);
CREATE INDEX marketing_sales_ilan ON marketing_sales (ilan_id) WHERE ilan_id IS NOT NULL;

GRANT SELECT, INSERT ON marketing_listings TO gtts_app;
GRANT UPDATE (durum, alan_id, alma_zamani, musteri_id, satis_id, kapanis_zamani) ON marketing_listings TO gtts_app;
ALTER TABLE marketing_listings ENABLE ROW LEVEL SECURITY;
CREATE POLICY sistem ON marketing_listings TO gtts_app USING (true) WITH CHECK (true);
-- Kişi bazında imha: ilan şirket kaydıdır, kalır (üstlenen ve yayımlayan başkasının kaydında; kişi satırı anonimleşir).
CREATE POLICY imha ON marketing_listings TO gtts_imha USING (true) WITH CHECK (true);

ALTER TABLE payout_lines DROP CONSTRAINT payout_lines_kalem_check;
ALTER TABLE payout_lines ADD CONSTRAINT payout_lines_kalem_check
    CHECK (kalem IN ('SAAT', 'STORY_POINT', 'KUPA', 'ACIK_GOREV', 'BASARI_ODULU', 'SABIT_UCRET', 'KOMISYON', 'ILAN_PRIMI'));
