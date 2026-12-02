-- Zamanlanmış rapor dağıtımı. Şartname v2 → API uç noktaları → Dış sistemler.
--
-- Abonelik, API istemcisinin kendi anahtarıyla tanımlanır: rapor türü, sıklık, hedef adres, biçim.
-- Dönem kapandıktan sonra hesaplama işi raporu hedefe POST eder ve HMAC ile imzalar; her deneme
-- report_deliveries'e yazılır.

CREATE TABLE report_subscriptions (
    id              uuid PRIMARY KEY,
    api_client_id   uuid NOT NULL REFERENCES api_clients(id),
    rapor_turu      text NOT NULL CHECK (rapor_turu IN ('mesai', 'zaman', 'toplanti', 'izin')),
    siklik          text NOT NULL CHECK (siklik IN ('GUNLUK', 'HAFTALIK', 'AYLIK')),
    hedef_url       text NOT NULL CHECK (hedef_url ~ '^https?://' AND char_length(hedef_url) <= 2000),
    format          text NOT NULL CHECK (format IN ('json', 'csv')),
    birim           uuid REFERENCES org_units(id),
    boyut           text CHECK (boyut IN ('musteri', 'proje', 'departman', 'is_turu')),
    dil             text NOT NULL DEFAULT 'tr' CHECK (dil IN ('tr', 'en')),
    aktif           boolean NOT NULL DEFAULT true,
    olusturma       timestamptz NOT NULL DEFAULT now(),
    iptal_zamani    timestamptz,
    -- Sıradaki gönderilecek dönemin son günü; dönemin başı sıklıktan çıkar.
    sonraki_bitis   date NOT NULL,
    -- Bu dönem için yapılan başarısız deneme sayısı ve bir sonraki deneme zamanı.
    deneme          smallint NOT NULL DEFAULT 0,
    sonraki_deneme  timestamptz
);
CREATE INDEX report_subscriptions_istemci ON report_subscriptions (api_client_id);
CREATE INDEX report_subscriptions_sirada ON report_subscriptions (sonraki_bitis) WHERE aktif;

CREATE TABLE report_deliveries (
    id               uuid PRIMARY KEY,
    subscription_id  uuid NOT NULL REFERENCES report_subscriptions(id),
    donem_baslangic  date NOT NULL,
    donem_bitis      date NOT NULL,
    deneme           smallint NOT NULL,
    zaman            timestamptz NOT NULL DEFAULT now(),
    durum            text NOT NULL CHECK (durum IN ('BASARILI', 'HATA')),
    http_kodu        int,
    hata             text CHECK (char_length(hata) <= 500),
    son_deneme       boolean NOT NULL,
    sure_ms          int NOT NULL,
    bayt             int NOT NULL
);
CREATE INDEX report_deliveries_abonelik ON report_deliveries (subscription_id, zaman DESC);

ALTER TABLE report_subscriptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE report_deliveries ENABLE ROW LEVEL SECURITY;
CREATE POLICY sistem ON report_subscriptions TO gtts_app USING (true) WITH CHECK (true);
CREATE POLICY sistem ON report_deliveries TO gtts_app USING (true) WITH CHECK (true);
GRANT SELECT, INSERT, UPDATE ON report_subscriptions TO gtts_app;
GRANT SELECT, INSERT ON report_deliveries TO gtts_app;
