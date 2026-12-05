-- Hata kaydı: masaüstü uygulamasının (ajan servisi, tepsi, pencereler), panelin ve sunucunun kendi hataları
-- kendiliğinden toplanır; sistem yöneticisi panelde Sistem → Hatalar'da görür (server/src/error-log.ts).
-- Aynı hata (parmak izi: kaynak, düzey, bileşen ve sayılardan arındırılmış ileti) aynı kaynaktan aynı gün
-- tek satırda sayılır. Kaynak başına günde en fazla 300 ayrı hata. 90 gün tutulur.
-- Cihaz ya da oturumla geldiyse kişinin verisidir: "Verilerimi indir"de yer alır, kişi imhasında silinir.
CREATE TABLE error_reports (
    id               bigserial PRIMARY KEY,
    parmak_izi       text NOT NULL CHECK (parmak_izi ~ '^[0-9a-f]{16}$'),
    kaynak           text NOT NULL CHECK (kaynak IN ('AJAN', 'TEPSI', 'PENCERE', 'PANEL', 'SUNUCU')),
    duzey            text NOT NULL CHECK (duzey IN ('UYARI', 'HATA', 'COKME')),
    bilesen          text NOT NULL CHECK (char_length(bilesen) BETWEEN 1 AND 200),
    mesaj            text NOT NULL CHECK (char_length(mesaj) BETWEEN 1 AND 2000),
    ayrinti          jsonb NOT NULL DEFAULT '{}' CHECK (pg_column_size(ayrinti) <= 32768),
    -- device:<id>, kisi:<id> ya da sunucu: sınır ve tekilleştirme anahtarı.
    kaynak_anahtari  text NOT NULL CHECK (char_length(kaynak_anahtari) <= 60),
    device_id        uuid REFERENCES devices(id),
    employee_id      uuid REFERENCES employees(id),
    surum            text CHECK (char_length(surum) <= 50),
    platform         text CHECK (char_length(platform) <= 200),
    gun              date NOT NULL,
    ilk_zaman        timestamptz NOT NULL,
    son_zaman        timestamptz NOT NULL,
    adet             integer NOT NULL DEFAULT 1 CHECK (adet > 0),
    UNIQUE (parmak_izi, kaynak_anahtari, gun)
);
CREATE INDEX error_reports_son ON error_reports (son_zaman DESC);
CREATE INDEX error_reports_grup ON error_reports (parmak_izi, son_zaman DESC);
CREATE INDEX error_reports_kisi ON error_reports (employee_id) WHERE employee_id IS NOT NULL;
CREATE INDEX error_reports_cihaz ON error_reports (device_id) WHERE device_id IS NOT NULL;

-- Sistem yöneticisinin "çözüldü" işareti (grup başına). İşaretten sonra yeniden görülen grup açık sayılır.
CREATE TABLE error_resolutions (
    parmak_izi  text PRIMARY KEY CHECK (parmak_izi ~ '^[0-9a-f]{16}$'),
    cozen       uuid REFERENCES employees(id),
    zaman       timestamptz NOT NULL DEFAULT now(),
    notu        text CHECK (char_length(notu) <= 2000)
);

ALTER TABLE error_reports ENABLE ROW LEVEL SECURITY;
CREATE POLICY uygulama ON error_reports TO gtts_app USING (true) WITH CHECK (true);
CREATE POLICY imha ON error_reports TO gtts_imha USING (true) WITH CHECK (true);
GRANT SELECT, INSERT, UPDATE, DELETE ON error_reports TO gtts_app;
GRANT USAGE ON SEQUENCE error_reports_id_seq TO gtts_app;
GRANT SELECT, DELETE ON error_reports TO gtts_imha;

ALTER TABLE error_resolutions ENABLE ROW LEVEL SECURITY;
CREATE POLICY uygulama ON error_resolutions TO gtts_app USING (true) WITH CHECK (true);
-- İmha görevlisi dokunmaz (çözen sütunu kalır, person.ts → KEPT); politika bütün RLS tablolarında bulunur.
CREATE POLICY imha ON error_resolutions TO gtts_imha USING (true) WITH CHECK (true);
GRANT SELECT, INSERT, UPDATE, DELETE ON error_resolutions TO gtts_app;
