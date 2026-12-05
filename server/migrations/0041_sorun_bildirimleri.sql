-- Sorun bildirimleri: çalışan masaüstü uygulamasından ya da panelden bir sorunu yazar; masaüstünde ajan
-- tanılama bilgisi ekler (sürüm, işletim sistemi, bağlantı, son uyarı ve hatalar). Sistem yöneticisi
-- panelde Sistem → Sorun bildirimleri'nde görür ve kapatır. Kişinin verisidir: "Verilerimi indir"de yer
-- alır, kişi imhasında silinir. Kişi başına günde en fazla 10 bildirim (routes/feedback.ts).
CREATE TABLE issue_reports (
    id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    employee_id     uuid NOT NULL REFERENCES employees(id),
    device_id       uuid REFERENCES devices(id),
    kaynak          text NOT NULL CHECK (kaynak IN ('MASAUSTU', 'PANEL')),
    aciklama        text NOT NULL CHECK (char_length(aciklama) BETWEEN 1 AND 4000),
    tanilama        jsonb NOT NULL DEFAULT '{}' CHECK (pg_column_size(tanilama) <= 65536),
    olusturma       timestamptz NOT NULL DEFAULT now(),
    kapanis_zamani  timestamptz,
    kapatan         uuid REFERENCES employees(id),
    kapanis_notu    text CHECK (char_length(kapanis_notu) <= 2000),
    CHECK ((kapanis_zamani IS NULL) = (kapatan IS NULL))
);
CREATE INDEX issue_reports_olusturma ON issue_reports (olusturma DESC);
CREATE INDEX issue_reports_kisi ON issue_reports (employee_id, olusturma DESC);

ALTER TABLE issue_reports ENABLE ROW LEVEL SECURITY;
CREATE POLICY uygulama ON issue_reports TO gtts_app USING (true) WITH CHECK (true);
CREATE POLICY imha ON issue_reports TO gtts_imha USING (true) WITH CHECK (true);
GRANT SELECT, INSERT, UPDATE ON issue_reports TO gtts_app;
GRANT SELECT, DELETE ON issue_reports TO gtts_imha;
