-- Kişi bazında imha · şartname v2 → Güvenlik, yetkilendirme ve saklama → İmha.
--
-- Ayrılışının üzerinden 6 yıl geçmiş çalışanın verisi aylık çalıştırılan imha aracıyla (server/src/tools/
-- person-destroy.ts) silinir. Araç uygulama sunucusunda değil, imha görevlisinde çalışır: veritabanına
-- gtts_imha rolüyle, ek deposuna kilidi aşabilen imha anahtarıyla bağlanır (dosya imha aracıyla aynı).
--
-- Kişinin kendi kayıtları silinir. Başkalarının kaydında yaptığı işlemler (onay, yükleme, görev açma,
-- vekalet) o kişilerin saklama süresine tabidir ve kalır; bu yüzden çalışan satırı silinmez,
-- kişisel alanları boşaltılır (anonimleştirme) ve imha_zamani yazılır. Her kişi için bir tutanak yazılır:
-- kişi kimliği (CRM personel numarası), ayrılış tarihi, tablo bazında silinen satır sayısı, dosya ve
-- sürüm sayısı, imha zamanı ve görevlisi. Tutanaktaki CRM numarası, CRM aynı kişiyi yeniden
-- gönderirse verinin yeniden oluşmasını da engeller.

ALTER TABLE employees ADD COLUMN imha_zamani timestamptz;

CREATE TABLE person_destructions (
    id              uuid PRIMARY KEY,
    employee_id     uuid NOT NULL REFERENCES employees(id),
    crm_personel_id text NOT NULL UNIQUE,
    ayrilis         date NOT NULL,
    imha_zamani     timestamptz NOT NULL,
    imha_hesabi     text NOT NULL,
    -- Tablo adı → silinen satır sayısı.
    silinen         jsonb NOT NULL,
    dosya_sayisi    integer NOT NULL,
    silinen_surum   integer NOT NULL
);

ALTER TABLE person_destructions ENABLE ROW LEVEL SECURITY;
CREATE POLICY sistem ON person_destructions TO gtts_app USING (true);
CREATE POLICY imha ON person_destructions TO gtts_imha USING (true) WITH CHECK (true);
GRANT SELECT ON person_destructions TO gtts_app;
GRANT SELECT, INSERT ON person_destructions TO gtts_imha;

-- 0002'deki "ALL TABLES" yetkisi yalnızca o gün var olan tablolara verilmişti; sonradan eklenenler de.
GRANT SELECT, DELETE ON ALL TABLES IN SCHEMA public TO gtts_imha;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, DELETE ON TABLES TO gtts_imha;

-- Anonimleştirme: yalnızca kişisel alanlar.
GRANT UPDATE (crm_personel_id, ad_soyad, eposta, dogum_tarihi, ise_giris, mesai_baslangic, mesai_bitis,
              aktif, ik_rolu_goruldu, son_ozet_tarihi, imha_zamani) ON employees TO gtts_imha;

-- Satır güvenliği açık her tabloda imha rolü bütün satırları görür ve silebilir. Sonradan eklenen
-- tablolarda politika eksikse kapsam testi (test/person-destroy.int.test.ts) düşer.
DO $$
DECLARE t regclass;
BEGIN
    FOR t IN
        SELECT c.oid::regclass FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') AND c.relrowsecurity AND NOT c.relispartition
          AND NOT EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid = c.oid AND p.polname = 'imha')
    LOOP
        EXECUTE format('CREATE POLICY imha ON %s TO gtts_imha USING (true) WITH CHECK (true)', t);
    END LOOP;
END $$;

-- Boşalan eski ham olay bölümleri kaldırılır. Bölüm anahtarı sunucu zamanıdır: geçmiş bir aya yeni satır
-- düşmez, boş bir geçmiş bölüm güvenle silinir. Tablo sahibinin yetkisiyle çalışır.
CREATE FUNCTION gtts_drop_empty_event_partitions(oncesi date) RETURNS SETOF text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
    p   record;
    bos boolean;
BEGIN
    FOR p IN
        SELECT c.oid::regclass AS tablo, c.relname AS ad FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
        WHERE i.inhparent = 'agent_events'::regclass AND c.relname ~ '^agent_events_[0-9]{4}_[0-9]{2}$'
        ORDER BY c.relname
    LOOP
        IF (to_date(substr(p.ad, 14), 'YYYY_MM') + interval '1 month')::date <= oncesi THEN
            EXECUTE format('SELECT NOT EXISTS (SELECT 1 FROM %s)', p.tablo) INTO bos;
            IF bos THEN
                EXECUTE format('DROP TABLE %s', p.tablo);
                RETURN NEXT p.ad;
            END IF;
        END IF;
    END LOOP;
END $$;
REVOKE ALL ON FUNCTION gtts_drop_empty_event_partitions(date) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gtts_drop_empty_event_partitions(date) TO gtts_imha;
