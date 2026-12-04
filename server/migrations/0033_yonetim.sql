-- Yönetim · 2026-12-04 kararı: personel, mesai, birimler ve yetkiler GTTS'te yönetilir (CRM yalnızca
-- giriş). Yetki modeli: rol şablonları + kişiye özel yetkiler; her atamanın kapsamı bir birim (alt
-- birimler dahil) ya da tüm şirket (birim_id NULL). Kişiden kaldırılan yetki, şablondan gelse bile
-- etkisizdir. Kök birimin yöneticisi (genel müdür) her yetkiye şirket genelinde sahiptir.
-- Yazma uygulama rolüyle; yetki src/auth/permissions.ts'te denetlenir, her değişiklik audit_log'a.

CREATE TABLE permission_templates (
    id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    ad          text NOT NULL UNIQUE CHECK (char_length(ad) BETWEEN 1 AND 100),
    aciklama    text CHECK (char_length(aciklama) <= 500),
    yetkiler    text[] NOT NULL DEFAULT '{}',
    olusturma   timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE permission_assignments (
    id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    employee_id  uuid NOT NULL REFERENCES employees(id),
    template_id  uuid REFERENCES permission_templates(id) ON DELETE CASCADE,
    yetki        text,
    birim_id     uuid REFERENCES org_units(id),
    veren_id     uuid REFERENCES employees(id),
    zaman        timestamptz NOT NULL DEFAULT now(),
    CHECK ((template_id IS NULL) <> (yetki IS NULL))
);
CREATE INDEX permission_assignments_calisan ON permission_assignments (employee_id);

CREATE TABLE permission_revokes (
    employee_id  uuid NOT NULL REFERENCES employees(id),
    yetki        text NOT NULL,
    PRIMARY KEY (employee_id, yetki)
);

-- Okuma ve yazma uygulama rolüyle (yetki uygulamada denetlenir); kişi kendi yetkisini görebilmeli,
-- yönetim ekranı başkalarınınkini. İzleyen bağlamı yok: satırlar yetki dışında kişi verisi taşımaz.
ALTER TABLE permission_templates ENABLE ROW LEVEL SECURITY;
ALTER TABLE permission_assignments ENABLE ROW LEVEL SECURITY;
ALTER TABLE permission_revokes ENABLE ROW LEVEL SECURITY;
CREATE POLICY uygulama ON permission_templates TO gtts_app USING (true) WITH CHECK (true);
CREATE POLICY uygulama ON permission_assignments TO gtts_app USING (true) WITH CHECK (true);
CREATE POLICY uygulama ON permission_revokes TO gtts_app USING (true) WITH CHECK (true);
CREATE POLICY imha ON permission_templates TO gtts_imha USING (true) WITH CHECK (true);
CREATE POLICY imha ON permission_assignments TO gtts_imha USING (true) WITH CHECK (true);
CREATE POLICY imha ON permission_revokes TO gtts_imha USING (true) WITH CHECK (true);
GRANT SELECT, INSERT, UPDATE, DELETE ON permission_templates, permission_assignments, permission_revokes TO gtts_app;
GRANT SELECT, DELETE ON permission_assignments, permission_revokes TO gtts_imha;

INSERT INTO permission_templates (ad, aciklama, yetkiler) VALUES
  ('Müdür yardımcısı', 'Personel ve birim yönetimi; işten çıkarma ve yetki verme hariç',
   ARRAY['PERSONEL_GORUNTULE','PERSONEL_EKLE','PERSONEL_DUZENLE','MESAI_DUZENLE','MOLA_DUZENLE','BIRIM_YONET','GOREV_ATA']),
  ('Ekip lideri', 'Ekibini görür ve görev atar',
   ARRAY['PERSONEL_GORUNTULE','GOREV_ATA']),
  ('İnsan kaynakları', 'İşe alma, işten çıkarma, mesai ve İK işlemleri',
   ARRAY['PERSONEL_GORUNTULE','PERSONEL_EKLE','PERSONEL_DUZENLE','PERSONEL_CIKAR','MESAI_DUZENLE','IK']),
  ('Muhasebe', 'Bordro ve muhasebe raporları',
   ARRAY['PERSONEL_GORUNTULE','MUHASEBE']),
  ('Sistem yöneticisi', 'Ofisler, cihazlar ve sistem sağlığı',
   ARRAY['SISTEM_YONETIMI']);

-- Günlük mola hakkı (dk): kişide tanımlıysa o, yoksa ekibinden yukarı doğru ilk tanımlı birim; hiçbiri
-- yoksa kural uygulanmaz. Aşılırsa MOLA_ASIMI istisnası.
ALTER TABLE org_units ADD COLUMN gunluk_mola_dk smallint CHECK (gunluk_mola_dk BETWEEN 0 AND 480);
ALTER TABLE employees ADD COLUMN gunluk_mola_dk smallint CHECK (gunluk_mola_dk BETWEEN 0 AND 480);

-- GTTS'te işe alınan kişinin personel numarası (crm_personel_id alanı, giriş token'ının sub'ı): P-0001…
CREATE SEQUENCE personel_no_seq;
GRANT USAGE ON SEQUENCE personel_no_seq TO gtts_app;
-- GTTS'te açılan birimin kimliği (crm_birim_id alanı): B-0001…
CREATE SEQUENCE birim_no_seq;
GRANT USAGE ON SEQUENCE birim_no_seq TO gtts_app;
