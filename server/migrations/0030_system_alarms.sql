-- Sistem sağlığı alarmları · şartname v2 → Operasyon → İzleme, Ofis alarmı, dosya deposu %80 uyarısı.
--
-- Sağlık işi dakikada bir koşar ve alarmları açar ya da kapatır:
--   OFIS_SESSIZ   bir ofiste mesai içinde, aktif olması beklenen en az bir çalışan varken 15 dakika
--                 boyunca hiç ajan olayı gelmedi (hedef: ofis kodu). Gece, hafta sonu ve tatilde açılmaz.
--   DEPO_DOLULUK  ek deposunun kullanımı ayrılan alanın %80'ini geçti (hedef: 'ekler').
-- Aynı alarmın aynı anda yalnızca bir açık satırı olur. Alarmlar kişi verisi taşımaz (yalnızca sayı ve
-- ofis); sistem yöneticisi GET /admin/health ile görür. Kapanalı bir yılı geçenler sağlık işinde silinir.
CREATE TABLE system_alarms (
    id        bigserial PRIMARY KEY,
    tur       text NOT NULL CHECK (tur IN ('OFIS_SESSIZ', 'DEPO_DOLULUK')),
    hedef     text NOT NULL CHECK (char_length(hedef) BETWEEN 1 AND 100),
    baslangic timestamptz NOT NULL,
    bitis     timestamptz,
    ayrinti   jsonb NOT NULL DEFAULT '{}',
    CHECK (bitis IS NULL OR bitis >= baslangic)
);
CREATE UNIQUE INDEX system_alarms_acik ON system_alarms (tur, hedef) WHERE bitis IS NULL;
CREATE INDEX system_alarms_baslangic ON system_alarms (baslangic DESC);

ALTER TABLE system_alarms ENABLE ROW LEVEL SECURITY;
CREATE POLICY sistem ON system_alarms TO gtts_app USING (true) WITH CHECK (true);
GRANT SELECT, INSERT, UPDATE, DELETE ON system_alarms TO gtts_app;
GRANT USAGE ON SEQUENCE system_alarms_id_seq TO gtts_app;
