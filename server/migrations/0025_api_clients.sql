-- Dış sistemler için API istemcileri. Şartname v2 → API uç noktaları → Dış sistemler.
--
-- Her istemcinin erişebileceği birimler (alt birimleriyle), alabileceği rapor türleri ve kişi bazında
-- veri alıp alamayacağı ayrı tanımlanır; varsayılan yalnızca toplamlar. İstemcileri yalnızca genel
-- müdür tanımlar; her tanım ve iptal denetim kaydına yazılır.
--
-- API anahtarının kendisi saklanmaz, yalnızca SHA-256 özeti. İmza anahtarı zamanlanmış gönderimleri
-- HMAC ile imzalamak için gerektiğinden saklanır; tabloyu yalnızca uygulama rolü okur.

-- İlk şemadaki iskelet tablolar hiç kullanılmadı ve boş: bu tanımla değiştirilir. Abonelikler
-- (zamanlanmış gönderim) sonraki göçte yeniden tanımlanır.
DROP TABLE report_subscriptions;
DROP TABLE api_clients;

CREATE TABLE api_clients (
    id             uuid PRIMARY KEY,
    ad             text NOT NULL CHECK (char_length(ad) BETWEEN 1 AND 100),
    anahtar_ozeti  text NOT NULL UNIQUE,
    anahtar_onek   text NOT NULL,
    imza_anahtari  text NOT NULL,
    birimler       uuid[] NOT NULL CHECK (cardinality(birimler) BETWEEN 1 AND 50),
    rapor_turleri  text[] NOT NULL CHECK (cardinality(rapor_turleri) >= 1
                                         AND rapor_turleri <@ ARRAY['mesai', 'zaman', 'toplanti', 'izin']),
    kisi_bazinda   boolean NOT NULL DEFAULT false,
    aktif          boolean NOT NULL DEFAULT true,
    olusturan      uuid NOT NULL REFERENCES employees(id),
    olusturma      timestamptz NOT NULL DEFAULT now(),
    iptal_zamani   timestamptz,
    son_kullanim   timestamptz
);
-- Aynı adla yalnızca bir etkin istemci (iptal edilenin adı yeniden kullanılabilir).
CREATE UNIQUE INDEX api_clients_ad ON api_clients (lower(ad)) WHERE aktif;

ALTER TABLE api_clients ENABLE ROW LEVEL SECURITY;
CREATE POLICY sistem ON api_clients TO gtts_app USING (true) WITH CHECK (true);
GRANT SELECT, INSERT, UPDATE ON api_clients TO gtts_app;
