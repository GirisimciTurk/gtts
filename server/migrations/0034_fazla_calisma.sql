-- Fazla çalışma onayı · 2026-12-04: haftalık 45 saati aşan çalışma (yalnızca Türkiye), hafta bitince
-- onaylayanın kuyruğuna düşer (doğrudan yönetici, vekil ya da üst; onaylayanı olmayan İK'ya). Karar hafta
-- başına bir satırdır; onaylanan süre hesaplanandan az olabilir. Karardan sonra hesap değişirse (ör.
-- onaylı düzeltme) hafta yeniden kuyruğa düşer ve yeni karar eskisinin yerine yazılır (denetim kaydında
-- ikisi de kalır). Okuma ve yazma uygulama rolüyle; yetki uygulamada denetlenir (approvals/approver.ts).

CREATE TABLE overtime_decisions (
    employee_id    uuid NOT NULL REFERENCES employees(id),
    hafta          date NOT NULL CHECK (extract(isodow FROM hafta) = 1),
    hesaplanan_sn  integer NOT NULL CHECK (hesaplanan_sn >= 0),
    onaylanan_sn   integer NOT NULL CHECK (onaylanan_sn >= 0 AND onaylanan_sn <= hesaplanan_sn),
    durum          text NOT NULL CHECK (durum IN ('ONAYLANDI','REDDEDILDI')),
    karar_veren    uuid NOT NULL REFERENCES employees(id),
    gerekce        text CHECK (char_length(gerekce) <= 500),
    karar_zamani   timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (employee_id, hafta)
);

ALTER TABLE overtime_decisions ENABLE ROW LEVEL SECURITY;
CREATE POLICY uygulama ON overtime_decisions TO gtts_app USING (true) WITH CHECK (true);
CREATE POLICY imha ON overtime_decisions TO gtts_imha USING (true) WITH CHECK (true);
GRANT SELECT, INSERT, UPDATE ON overtime_decisions TO gtts_app;
GRANT SELECT, DELETE ON overtime_decisions TO gtts_imha;
