-- Olay zamanının bilgisayar saatinden bağımsız doğrulanması (kurcalanmazlık).
--
-- Ajan her olayla ve her gönderimle bilgisayarın açılış sayacını gönderir (açılıştan beri geçen süre,
-- uyku dahil; kullanıcı değiştiremez). Olay ile gönderim aynı ajan çalışmasındaysa sunucu olayın gerçek
-- zamanını kendi saatinden hesaplar: sunucu zamanı − (gönderimdeki sayaç − olaydaki sayaç).
--
-- zaman_dogrulandi: gerçek zaman bu yolla hesaplandı. Çevrimdışı kalıp yeniden başlatılan bilgisayarın
--   olaylarında (önceki çalışmanın sayacı) ve eski ajanlarda hesaplanamaz; gecikmeli ve doğrulanmamış olay
--   kanıt dökümünde ayrıca gösterilir.
-- bildirilen_zaman: bilgisayarın bildirdiği zaman 2 dakikadan fazla saptıysa (saat geri ya da ileri
--   alınmış) cihaz_zamani gerçek zamanla yazılır, bildirilen zaman burada saklanır; aksi halde NULL.
ALTER TABLE agent_events
    ADD COLUMN zaman_dogrulandi boolean NOT NULL DEFAULT false,
    ADD COLUMN bildirilen_zaman timestamptz;
