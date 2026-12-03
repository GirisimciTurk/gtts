-- Günlük şifreli yedek · şartname v2 → Operasyon: "Veritabanının ve dosya deposunun günlük şifreli
-- yedeği, ofisteki bir cihaza alınır." Yedeği `backup` servisi (src/tools/backup.ts) tablo sahibi olarak
-- alır ve her çalışmayı buraya yazar. Sağlık işi son başarılı yedek 26 saatten eskiyse ya da son çalışma
-- başarısızsa YEDEK alarmı açar; sistem yöneticisi GET /admin/health ile görür. Kişi verisi yoktur.
CREATE TABLE backup_runs (
    id            bigserial PRIMARY KEY,
    baslangic     timestamptz NOT NULL,
    bitis         timestamptz NOT NULL,
    durum         text NOT NULL CHECK (durum IN ('BASARILI', 'HATALI')),
    db_dosyasi    text,
    db_bayt       bigint,
    ek_sayisi     integer NOT NULL DEFAULT 0,
    ek_yeni       integer NOT NULL DEFAULT 0,
    ek_kaldirilan integer NOT NULL DEFAULT 0,
    hata          text CHECK (char_length(hata) <= 2000),
    CHECK (bitis >= baslangic),
    CHECK (durum = 'HATALI' OR db_dosyasi IS NOT NULL)
);
CREATE INDEX backup_runs_bitis ON backup_runs (bitis DESC);

ALTER TABLE backup_runs ENABLE ROW LEVEL SECURITY;
CREATE POLICY sistem ON backup_runs FOR SELECT TO gtts_app USING (true);
-- İmha rolü bütün RLS tablolarında politikalı (0031); burada kişi verisi yok, satırlarına dokunmaz.
CREATE POLICY imha ON backup_runs TO gtts_imha USING (true) WITH CHECK (true);
GRANT SELECT ON backup_runs TO gtts_app;

ALTER TABLE system_alarms DROP CONSTRAINT system_alarms_tur_check;
ALTER TABLE system_alarms ADD CONSTRAINT system_alarms_tur_check CHECK (tur IN ('OFIS_SESSIZ', 'DEPO_DOLULUK', 'YEDEK'));
