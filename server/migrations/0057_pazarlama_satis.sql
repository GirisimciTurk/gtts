-- Dış pazarlamacı (kullanıcı kararı, 9 Aralık 2026), 2. aşama: müşteri kaydı, 90 gün koruma, satış bildirimi ve onayı,
-- satışın iç ekibe bağlanması.
--
--   - Müşteriyi ilk kaydeden pazarlamacı 90 gün korunur: bu sürede başka pazarlamacı aynı müşteriyi (ad, vergi no ya
--     da alan adı eşleşmesi) kaydedemez. Onaylanan satış korumayı onay anından 90 gün uzatır. Süresi dolan müşteriyi
--     başka bir pazarlamacı kaydedebilir; eski kayıt geçmiş olarak kalır.
--   - Satışı pazarlamacı bildirir (müşteri, katalogdaki iş, anlaşılan bedel); PAZARLAMA yetkisi onaylar ya da
--     gerekçesiyle reddeder. Onayda komisyon oranı satışa kilitlenir (sonraki oran değişikliği etkilemez) ve satış işi
--     yapacak birime bağlanır; birim yöneticisi görev kartını satışa bağlar, pazarlamacı birimi ve kartın durumunu görür.
--   - Komisyon tahsilattan doğar (3. aşama): bu aşamada para hareketi yoktur.

CREATE TABLE marketing_customers (
    id             uuid PRIMARY KEY,
    pazarlamaci_id uuid NOT NULL REFERENCES employees(id),
    unvan          text NOT NULL CHECK (char_length(unvan) BETWEEN 2 AND 200),
    -- Eşleştirme anahtarları (src/routes/marketing.ts, musteriAnahtari): küçük harf, noktalama ve şirket eki yok.
    ad_anahtar     text NOT NULL CHECK (char_length(ad_anahtar) BETWEEN 1 AND 200),
    -- Yalnızca harf ve rakam, büyük harf.
    vergi_no       text CHECK (vergi_no ~ '^[0-9A-Z]{5,20}$'),
    -- www. ve yol olmadan, küçük harf.
    alan_adi       text CHECK (alan_adi ~ '^[a-z0-9.-]{3,120}$'),
    yetkili        text NOT NULL DEFAULT '' CHECK (char_length(yetkili) <= 120),
    iletisim       text NOT NULL DEFAULT '' CHECK (char_length(iletisim) <= 200),
    notlar         text NOT NULL DEFAULT '' CHECK (char_length(notlar) <= 2000),
    koruma_bitis   timestamptz NOT NULL,
    zaman          timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX marketing_customers_kisi_ad ON marketing_customers (pazarlamaci_id, ad_anahtar);
CREATE INDEX marketing_customers_ad ON marketing_customers (ad_anahtar);
CREATE INDEX marketing_customers_vergi ON marketing_customers (vergi_no) WHERE vergi_no IS NOT NULL;
CREATE INDEX marketing_customers_alan ON marketing_customers (alan_adi) WHERE alan_adi IS NOT NULL;

CREATE TABLE marketing_sales (
    id             uuid PRIMARY KEY,
    pazarlamaci_id uuid NOT NULL REFERENCES employees(id),
    musteri_id     uuid NOT NULL REFERENCES marketing_customers(id),
    offering_id    uuid NOT NULL REFERENCES sales_offerings(id),
    -- Müşteriyle anlaşılan bedel; komisyon bundan değil tahsil edilen tutardan hesaplanır (3. aşama).
    tutar          numeric(14, 2) NOT NULL CHECK (tutar > 0),
    para_birimi    text NOT NULL CHECK (para_birimi IN ('USD', 'EUR', 'TRY')),
    aciklama       text NOT NULL DEFAULT '' CHECK (char_length(aciklama) <= 2000),
    durum          text NOT NULL DEFAULT 'BEKLIYOR' CHECK (durum IN ('BEKLIYOR', 'ONAYLANDI', 'REDDEDILDI', 'IPTAL')),
    -- Onayda katalogdaki orandan kilitlenir.
    komisyon_orani numeric(5, 2) CHECK (komisyon_orani > 0 AND komisyon_orani <= 100),
    -- İşi yapan birim (onayda; varsayılanı katalogdaki birim).
    birim_id       uuid REFERENCES org_units(id),
    -- Birim yöneticisinin satışa bağladığı görev kartı.
    task_id        uuid UNIQUE REFERENCES tasks(id),
    karar_veren_id uuid REFERENCES employees(id),
    karar_zamani   timestamptz,
    karar_notu     text NOT NULL DEFAULT '' CHECK (char_length(karar_notu) <= 1000),
    zaman          timestamptz NOT NULL DEFAULT now(),
    CHECK (durum = 'BEKLIYOR' OR (karar_zamani IS NOT NULL AND karar_veren_id IS NOT NULL)),
    CHECK (durum NOT IN ('ONAYLANDI') OR komisyon_orani IS NOT NULL)
);
CREATE INDEX marketing_sales_kisi ON marketing_sales (pazarlamaci_id, zaman DESC);
CREATE INDEX marketing_sales_bekleyen ON marketing_sales (zaman) WHERE durum = 'BEKLIYOR';
CREATE INDEX marketing_sales_birim ON marketing_sales (birim_id) WHERE birim_id IS NOT NULL;
CREATE INDEX marketing_sales_musteri ON marketing_sales (musteri_id);

GRANT SELECT, INSERT ON marketing_customers, marketing_sales TO gtts_app;
GRANT UPDATE (yetkili, iletisim, notlar, koruma_bitis) ON marketing_customers TO gtts_app;
GRANT UPDATE (durum, komisyon_orani, birim_id, task_id, karar_veren_id, karar_zamani, karar_notu) ON marketing_sales TO gtts_app;
ALTER TABLE marketing_customers ENABLE ROW LEVEL SECURITY;
ALTER TABLE marketing_sales ENABLE ROW LEVEL SECURITY;
CREATE POLICY sistem ON marketing_customers TO gtts_app USING (true) WITH CHECK (true);
CREATE POLICY sistem ON marketing_sales TO gtts_app USING (true) WITH CHECK (true);

-- Kişi bazında imha: müşteri ve satış şirketin ticari ve mali kaydıdır (komisyon ödemesinin dayanağı), kalır; kişi
-- satırı anonimleşir. Satışa bağlı görev kartı da kalır (src/destruction/person.ts).
CREATE POLICY imha ON marketing_customers TO gtts_imha USING (true) WITH CHECK (true);
CREATE POLICY imha ON marketing_sales TO gtts_imha USING (true) WITH CHECK (true);
GRANT SELECT ON marketing_sales TO gtts_imha;
