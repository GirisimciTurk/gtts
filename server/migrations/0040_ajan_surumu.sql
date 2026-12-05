-- Cihazdaki ajanın sürümü (ajan her istekte User-Agent'ta bildirir: "gtts-agent/0.1.523"). Panel
-- Sistem → Cihazlar'da gösterilir; Windows ajanı yeni sürümü sunucudan öğrenip kendini günceller.
ALTER TABLE devices ADD COLUMN ajan_surumu text CHECK (char_length(ajan_surumu) <= 40);
