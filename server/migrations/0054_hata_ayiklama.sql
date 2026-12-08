-- SynergyHub hata ayıklama turu (8 Aralık 2026).

-- Kahve eşleşmeleri yalnızca eşlere görünür: İK yalnızca katılım sayılarını görür (GET /coffee/stats), kimin kimle
-- eşleştiğini görmez. Kişi kendi üyelik satırlarını görür.
DROP POLICY kullanici ON coffee_members;
CREATE POLICY kullanici ON coffee_members FOR SELECT TO gtts_kullanici USING (employee_id = gtts_izleyen());

-- Çalışma türü değişen kişinin eski türden kalan kalemleri ayrı hakedişe girer (serbest döneminin saatleri faturayla,
-- tam zamanlı döneminin ödülleri bordroyla): bir ayda kişi başına tür başına bir hakediş.
ALTER TABLE payouts DROP CONSTRAINT payouts_ay_employee_id_key;
ALTER TABLE payouts ADD CONSTRAINT payouts_ay_employee_id_calisma_turu_key UNIQUE (ay, employee_id, calisma_turu);

-- Serbest uzmanlıktan tam zamanlıya geçenin izin kıdemi geçiş gününden sayılır (serbest dönem iş sözleşmesi değildir);
-- boşsa işe giriş tarihi. Önceki tam zamanlı döneminin dolmuş yılları korunacak biçimde geriye kaydırılır.
ALTER TABLE employees ADD COLUMN izin_kidem_baslangic date;

-- Gizlenen Merak sorusu haftasını tutmaz: İK yerine yenisini yayımlayabilir.
DROP INDEX questions_merak_hafta;
CREATE UNIQUE INDEX questions_merak_hafta ON questions (hafta) WHERE tur = 'MERAK' AND gizlenme IS NULL;

-- Yanıt seçiminin anı: seçilen yanıtın yazarı imha edilince yanıt silinir ve secilen_yanit_id boşalır (ON DELETE SET NULL);
-- seçim anı kalır, soran ikinci kez seçip ikinci Bilgelik Kupası veremez.
ALTER TABLE questions ADD COLUMN secim_zamani timestamptz;
UPDATE questions q SET secim_zamani = coalesce(
    (SELECT min(r.zaman) FROM recognitions r WHERE r.kaynak = 'soru:' || q.id::text), q.zaman)
WHERE q.secilen_yanit_id IS NOT NULL
   OR EXISTS (SELECT 1 FROM recognitions r WHERE r.kaynak = 'soru:' || q.id::text);
GRANT UPDATE (secim_zamani) ON questions TO gtts_app;
