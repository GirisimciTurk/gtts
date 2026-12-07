-- Aylık puantaj onayı (src/timesheet.ts): ay bitince çalışan kendi puantajını (günler: geliş, çıkış, net
-- çalışma, geç gelme, erken çıkış, devamsızlık; ay toplamı) masaüstünden onaylar ya da gerekçeyle itiraz eder.
-- Karar, çalışanın gördüğü puantajın kanonik metnine (icerik) ve onun SHA-256 özetine (ozet) bağlanır;
-- puantaj sonradan değişirse (onaylanan düzeltme, geç gelen kayıt) özet tutmaz ve yeniden onay istenir.
-- Satırlar değişmez: her karar yeni bir satırdır, geçerli olan en sonuncusudur. Karar denetim kaydına da
-- yazılır ve günlük mühürle zincirlenir.
CREATE TABLE timesheet_approvals (
    id          uuid PRIMARY KEY,
    employee_id uuid NOT NULL REFERENCES employees(id),
    ay          char(7) NOT NULL CHECK (ay ~ '^\d{4}-(0[1-9]|1[0-2])$'),
    karar       text NOT NULL CHECK (karar IN ('ONAY', 'ITIRAZ')),
    ozet        char(64) NOT NULL,
    icerik      text NOT NULL,
    itiraz      text CHECK (itiraz IS NULL OR length(itiraz) <= 1000),
    CHECK ((karar = 'ITIRAZ') = (itiraz IS NOT NULL)),
    device_id   uuid,
    ip          inet,
    zaman       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX timesheet_approvals_kisi_ay ON timesheet_approvals (employee_id, ay, zaman DESC);

GRANT SELECT, INSERT ON timesheet_approvals TO gtts_app;
ALTER TABLE timesheet_approvals ENABLE ROW LEVEL SECURITY;
CREATE POLICY sistem ON timesheet_approvals TO gtts_app USING (true) WITH CHECK (true);
-- CRM ekranı: kendisi, İK ve ayın son gününde yönetici zinciri.
GRANT SELECT ON timesheet_approvals TO gtts_kullanici;
CREATE POLICY kullanici ON timesheet_approvals FOR SELECT TO gtts_kullanici
    USING (employee_id = gtts_izleyen() OR gtts_ik()
           OR gtts_yonetir(gtts_izleyen(), employee_id, ((ay || '-01')::date + interval '1 month' - interval '1 day')::date));

-- Kişi bazında imha (src/destruction/person.ts).
CREATE POLICY imha ON timesheet_approvals TO gtts_imha USING (true) WITH CHECK (true);
GRANT SELECT, DELETE ON timesheet_approvals TO gtts_imha;

-- Ay bitince puantajını onaylamayan çalışana masaüstü bildirimi.
ALTER TABLE notifications DROP CONSTRAINT notifications_tur_check;
ALTER TABLE notifications ADD CONSTRAINT notifications_tur_check
    CHECK (tur IN ('ISTISNA', 'TATIL_TAKVIMI', 'TOPLANTI', 'GOREV', 'SORUN_BILDIRIMI', 'PUANTAJ'));
