-- Onay kuyruğu · şartname v2 → CRM ekranları → Onay kuyruğu ("karar ve gerekçe").
-- Karar gerekçesi talep satırında tutulur; karar ayrıca denetim kaydına yazılır.
ALTER TABLE field_days ADD COLUMN karar_gerekcesi text CHECK (char_length(karar_gerekcesi) <= 500);
ALTER TABLE corrections ADD COLUMN karar_gerekcesi text CHECK (char_length(karar_gerekcesi) <= 500);
GRANT UPDATE (karar_gerekcesi) ON field_days, corrections TO gtts_app;
CREATE INDEX field_days_bekleyen ON field_days (employee_id) WHERE durum = 'BEKLIYOR';
