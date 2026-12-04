-- Uzaktan cihaz denetimi · 2026-12-04: sistem yöneticisi panelden cihazı devre dışı bırakır ya da siler.
--
-- Devre dışı (aktif = false): sunucu cihaza 403 + kod CIHAZ_DEVRE_DISI döner; ajan olay toplamayı durdurur,
-- masaüstü uygulamalarını (tepsi, pencereler) kapatır ve 5 dakikada bir yeniden etkinleştirilmiş mi diye bakar.
-- Silme (silinme_zamani dolu): sunucu 410 + kod CIHAZ_SILINDI döner; ajan uygulamaları kapatır, cihazdaki GTTS
-- kimliğini (anahtar, sertifika, token'lar, gönderilmemiş olay kuyruğu) siler ve durur. Silinen cihaz yeniden
-- etkinleştirilemez; bilgisayar yeniden kaydedilirse yeni bir cihaz olur. Satır silinmez: geçmiş olaylar ve ekler
-- cihaz kimliğini taşır (saklama süresi boyunca kalır, kişi imhasında kişiyle birlikte silinir).
--
-- komut_iletildi: devre dışı bırakma ya da silme komutunun cihaza ulaştığı an (sunucu 403/410'u ilk kez
-- döndüğünde yazılır). Panel "cihaza iletildi" / "cihazın bağlanması bekleniyor" diye gösterir.
-- son_baglanti: cihazın kimliği doğrulanmış son isteği (dakikada en çok bir kez yazılır).

ALTER TABLE devices
    ADD COLUMN silinme_zamani  timestamptz,
    ADD COLUMN silinme_gerekce text CHECK (char_length(silinme_gerekce) <= 300),
    ADD COLUMN komut_iletildi  timestamptz,
    ADD COLUMN son_baglanti    timestamptz,
    ADD CONSTRAINT devices_silinen_aktif_olamaz CHECK (silinme_zamani IS NULL OR NOT aktif);
