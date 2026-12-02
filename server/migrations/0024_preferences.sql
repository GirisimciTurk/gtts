-- Çalışanın görüntüleme tercihleri (karar: 2 Aralık 2026, ajan penceresinde Ayarlar sekmesi).
--
-- Dil, bölge biçimi (tarih ve sayı), saat sistemi (24/12), para birimi ve haftanın ilk günü. Kayıt
-- yoksa varsayılanlar çalışanın ülkesinden türetilir. Ülke ve saat dilimi burada değildir: CRM'den
-- (İK) gelir, iş gününün 05:00 sınırını ve resmî tatilleri belirler.

CREATE TABLE employee_preferences (
    employee_id       uuid PRIMARY KEY REFERENCES employees(id),
    dil               text NOT NULL CHECK (dil IN ('tr', 'en')),
    bolge             text NOT NULL CHECK (bolge ~ '^[a-z]{2}-[A-Z]{2}$'),
    saat_sistemi      smallint NOT NULL CHECK (saat_sistemi IN (12, 24)),
    para_birimi       char(3) NOT NULL CHECK (para_birimi ~ '^[A-Z]{3}$'),
    hafta_baslangici  smallint NOT NULL CHECK (hafta_baslangici IN (0, 1)),  -- 0 Pazar, 1 Pazartesi
    guncelleme        timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE employee_preferences ENABLE ROW LEVEL SECURITY;
CREATE POLICY sistem ON employee_preferences TO gtts_app USING (true) WITH CHECK (true);
GRANT SELECT, INSERT, UPDATE ON employee_preferences TO gtts_app;
