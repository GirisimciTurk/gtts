-- Tatil takvimi ve izin türü yönetimi · şartname v2 → Resmi tatil takvimi; İzin türleri.
--
-- "Sabit tarihli tatiller sistemde hazır gelir … İK, her yılın sonunda bir sonraki yılın tarihlerini
-- resmi takvime göre girer ve onaylar. Sistem, aralık ayında gelecek yılın takvimi henüz
-- onaylanmamışsa İK'ya hatırlatma gönderir."
--
-- holiday_calendars: ülke başına yıllık takvim. Satır ilk kez açıldığında (TR için) sabit tarihli
-- tatiller eklenir; böylece İK'nın kaldırdığı bir tatil sonraki turda geri gelmez. Onay bu satırdadır.
-- Tatiller silinmez: kaldırılan tatil `aktif = false` olur (aynı tatil yeniden eklenirse açılır).

CREATE TABLE holiday_calendars (
    yil         smallint NOT NULL CHECK (yil BETWEEN 2000 AND 2100),
    ulke        char(2) NOT NULL,
    acilis      timestamptz NOT NULL DEFAULT now(),
    onaylayan   uuid REFERENCES employees(id),
    onay_zamani timestamptz,
    PRIMARY KEY (yil, ulke),
    CHECK ((onaylayan IS NULL) = (onay_zamani IS NULL))
);
GRANT SELECT, INSERT ON holiday_calendars TO gtts_app;
GRANT UPDATE (onaylayan, onay_zamani) ON holiday_calendars TO gtts_app;
GRANT SELECT ON holiday_calendars TO gtts_kullanici;

ALTER TABLE holidays ADD COLUMN aktif boolean NOT NULL DEFAULT true;
ALTER TABLE holidays ADD COLUMN degistiren uuid REFERENCES employees(id);
ALTER TABLE holidays ADD COLUMN degisim_zamani timestamptz;
ALTER TABLE holidays ADD CONSTRAINT holidays_yarim_gun
    CHECK (kapsam = 'OGLEDEN_SONRA' OR baslangic_saati IS NULL);
CREATE INDEX holidays_ulke_tarih ON holidays (ulke, tarih) WHERE aktif;

-- İzin türü: ad tekil (etkin olanlar arasında), birim ve özel nitelik oluşturulduktan sonra değişmez
-- (uygulama denetler; geçmiş talepler ve görünürlük maskeleri bunlara bağlıdır).
ALTER TABLE leave_types ADD CONSTRAINT leave_types_ad CHECK (char_length(ad) BETWEEN 1 AND 100);
CREATE UNIQUE INDEX leave_types_ad_tekil ON leave_types (lower(ad)) WHERE aktif;
