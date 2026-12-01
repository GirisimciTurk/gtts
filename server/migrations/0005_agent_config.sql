-- Ajan ayarları · şartname v2 → Masaüstü ajanı → Boşta algılama ("Eşik departman bazında değiştirilebilir")

-- Birimin boşta eşiği (saniye). Boşsa üst birimden, o da yoksa varsayılan 15 dakika alınır.
ALTER TABLE org_units ADD COLUMN bosta_esigi_sn int CHECK (bosta_esigi_sn BETWEEN 300 AND 3600);
