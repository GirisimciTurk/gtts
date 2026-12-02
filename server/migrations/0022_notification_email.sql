-- Bildirimlerin günlük özet e-postası · kişi başına günde bir e-posta (alıcının yerel saatiyle 17:30),
-- o güne kadar e-postayla gitmemiş okunmamış bildirimlerle; okunmamış bildirim yoksa e-posta gitmez.
-- Gönderim Zaman Servisinden şirketin SMTP sunucusuyla yapılır; adres CRM senkronizasyonundaki e-postadır.

ALTER TABLE notifications ADD COLUMN eposta_zamani timestamptz;
GRANT UPDATE (eposta_zamani) ON notifications TO gtts_app;

-- Özetin o gün (alıcının yerel takvim günü) değerlendirildiği gün; aynı gün ikinci özet gitmez.
ALTER TABLE employees ADD COLUMN son_ozet_tarihi date;
GRANT UPDATE (son_ozet_tarihi) ON employees TO gtts_app;
