-- Hesaplama kuyruğunda yeniden deneme; çalışanın kendi görevini iptal etmesi; sorun bildirimi kapanınca
-- bildirene haber.

-- Hesaplanamayan bir gün kuyruğu tıkamaz: her başarısız denemede bekleme katlanır (1, 2, 4 … dakika, en
-- fazla 6 saat), 10 denemeden sonra gün atlanır (sistem sağlığındaki kuyruk sayısında görünür, son hata
-- `son_hata`'da). Gün yeniden kuyruğa yazılınca (yeni olay, düzeltme, sınıflandırma) sayaç sıfırlanır.
ALTER TABLE recompute_queue
    ADD COLUMN deneme smallint NOT NULL DEFAULT 0,
    ADD COLUMN son_hata text,
    ADD COLUMN sonraki_deneme timestamptz NOT NULL DEFAULT clock_timestamp();
CREATE INDEX recompute_queue_sonraki_deneme ON recompute_queue (sonraki_deneme);

-- Görev iptali: çalışan kendi açtığı görevi iptal eder (yöneticinin atadığı görev iptal edilemez).
-- İptal edilen görev açık listelerden ve bugünün planından kalkar; geçmiş planlarda ve sürelerde kalır.
ALTER TABLE tasks DROP CONSTRAINT tasks_durum_check;
ALTER TABLE tasks ADD CONSTRAINT tasks_durum_check CHECK (durum IN ('ACIK', 'TAMAMLANDI', 'IPTAL'));

-- Sorun bildirimi kapatılınca bildiren kişiye bildirim gider (ajan bildirim kutusu ve panel).
ALTER TABLE notifications DROP CONSTRAINT notifications_tur_check;
ALTER TABLE notifications ADD CONSTRAINT notifications_tur_check
    CHECK (tur IN ('ISTISNA', 'TATIL_TAKVIMI', 'TOPLANTI', 'GOREV', 'SORUN_BILDIRIMI'));
