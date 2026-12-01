-- Benim günüm: izin bakiyesi ve "verimi kim görüntüledi" · şartname v2 → Yıllık izin bakiyesi;
-- Güvenlik → Denetim kaydı ("Her çalışan, kendi verisini kimin ne zaman görüntülediğini … görür").

-- Hak ediş satırı her kıdem yılı için bir kez yazılır (iş idempotent olsun).
ALTER TABLE leave_balances ADD COLUMN hak_edis_yili smallint;
CREATE UNIQUE INDEX leave_balances_hak_edis ON leave_balances (employee_id, hak_edis_yili) WHERE hareket = 'HAK_EDIS';

GRANT SELECT ON leave_balances, access_log TO gtts_kullanici;

ALTER TABLE leave_balances ENABLE ROW LEVEL SECURITY;
CREATE POLICY sistem ON leave_balances TO gtts_app USING (true) WITH CHECK (true);
CREATE POLICY kullanici ON leave_balances FOR SELECT TO gtts_kullanici
    USING (employee_id = gtts_izleyen() OR gtts_ik());

ALTER TABLE access_log ENABLE ROW LEVEL SECURITY;
CREATE POLICY sistem ON access_log TO gtts_app USING (true) WITH CHECK (true);
CREATE POLICY kullanici ON access_log FOR SELECT TO gtts_kullanici
    USING (hedef_employee = gtts_izleyen());
