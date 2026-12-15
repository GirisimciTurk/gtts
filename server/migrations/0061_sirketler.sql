-- Several companies in one database (15 Dec 2026 decision: SyncHUB opens to every EKYP account).
--
-- Every table gets `sirket_id`. The application roles only see and write the rows of the company set on the
-- connection (setting `gtts.sirket`, put there by src/db/client.ts). The rule is a RESTRICTIVE policy, so it is
-- ANDed with all existing policies: a query that forgets the company cannot reach another company's rows.
-- No setting = no rows, no writes. Tools that run as the owner or as gtts_imha are not limited; their inserts
-- fall back to the home company.

CREATE FUNCTION gtts_sirket() RETURNS uuid LANGUAGE sql STABLE AS $$
    SELECT nullif(current_setting('gtts.sirket', true), '')::uuid
$$;

-- Column default only. The policies use gtts_sirket(), so this fallback never lets the application in.
CREATE FUNCTION gtts_varsayilan_sirket() RETURNS uuid LANGUAGE sql STABLE AS $$
    SELECT coalesce(nullif(current_setting('gtts.sirket', true), '')::uuid, '00000000-0000-4000-8000-000000000001'::uuid)
$$;

CREATE TABLE companies (
    id       uuid PRIMARY KEY,
    ad       text NOT NULL CHECK (char_length(ad) BETWEEN 1 AND 120),
    -- SIRKET: a team; KISISEL: one person using SyncHUB alone, nobody else can join.
    tur      text NOT NULL CHECK (tur IN ('SIRKET', 'KISISEL')),
    kuran    text CHECK (char_length(kuran) <= 254),          -- verified EKYP email that created it
    kurulus  timestamptz NOT NULL DEFAULT now(),
    kapanis  timestamptz
);
CREATE INDEX companies_kuran ON companies (lower(kuran));
INSERT INTO companies (id, ad, tur)
SELECT '00000000-0000-4000-8000-000000000001',
       coalesce((SELECT ad FROM org_units WHERE ust_birim_id IS NULL AND tur = 'SIRKET' ORDER BY ad LIMIT 1), 'Şirket'), 'SIRKET';

-- Columns. A constant default fills the existing rows without touching them (no triggers, no rewrite).
DO $$
DECLARE
    t record;
BEGIN
    FOR t IN
        SELECT c.relname FROM pg_class c
        WHERE c.relnamespace = current_schema()::regnamespace AND c.relkind IN ('r', 'p') AND NOT c.relispartition
          AND c.relname NOT IN ('schema_migrations', 'companies', 'backup_runs')
        ORDER BY c.relname
    LOOP
        EXECUTE format('ALTER TABLE %I ADD COLUMN sirket_id uuid NOT NULL DEFAULT %L REFERENCES companies(id)',
                       t.relname, '00000000-0000-4000-8000-000000000001');
        EXECUTE format('ALTER TABLE %I ALTER COLUMN sirket_id SET DEFAULT gtts_varsayilan_sirket()', t.relname);
    END LOOP;
END $$;

-- Keys that were unique in the whole database are unique in a company.
ALTER TABLE employees           DROP CONSTRAINT employees_crm_personel_id_key,
                                ADD CONSTRAINT employees_crm_personel_id_key UNIQUE (sirket_id, crm_personel_id);
ALTER TABLE org_units           DROP CONSTRAINT org_units_crm_birim_id_key,
                                ADD CONSTRAINT org_units_crm_birim_id_key UNIQUE (sirket_id, crm_birim_id);
ALTER TABLE offices             DROP CONSTRAINT offices_kod_key,
                                ADD CONSTRAINT offices_kod_key UNIQUE (sirket_id, kod);
ALTER TABLE delegations         DROP CONSTRAINT delegations_crm_vekalet_id_key,
                                ADD CONSTRAINT delegations_crm_vekalet_id_key UNIQUE (sirket_id, crm_vekalet_id);
ALTER TABLE holiday_calendars   DROP CONSTRAINT holiday_calendars_pkey, ADD PRIMARY KEY (sirket_id, yil, ulke);
ALTER TABLE error_reports       DROP CONSTRAINT error_reports_parmak_izi_kaynak_anahtari_gun_key,
                                ADD CONSTRAINT error_reports_tekil UNIQUE (sirket_id, parmak_izi, kaynak_anahtari, gun);
ALTER TABLE error_resolutions   DROP CONSTRAINT error_resolutions_pkey, ADD PRIMARY KEY (sirket_id, parmak_izi);
ALTER TABLE ekyp_meetings       DROP CONSTRAINT ekyp_meetings_pkey, ADD PRIMARY KEY (sirket_id, harici_id);
ALTER TABLE ekyp_hook_events    DROP CONSTRAINT ekyp_hook_events_pkey, ADD PRIMARY KEY (sirket_id, olay_id);
ALTER TABLE person_destructions DROP CONSTRAINT person_destructions_crm_personel_id_key,
                                ADD CONSTRAINT person_destructions_crm_personel_id_key UNIQUE (sirket_id, crm_personel_id);
ALTER TABLE permission_templates DROP CONSTRAINT permission_templates_ad_key,
                                ADD CONSTRAINT permission_templates_ad_key UNIQUE (sirket_id, ad);
ALTER TABLE shift_templates     DROP CONSTRAINT shift_templates_ad_key,
                                ADD CONSTRAINT shift_templates_ad_key UNIQUE (sirket_id, ad);
ALTER TABLE evidence_seals      DROP CONSTRAINT evidence_seals_pkey, ADD PRIMARY KEY (sirket_id, gun);
ALTER TABLE evidence_seals      DROP CONSTRAINT evidence_seals_kok_key,
                                ADD CONSTRAINT evidence_seals_kok_key UNIQUE (sirket_id, kok);
ALTER TABLE achievement_periods DROP CONSTRAINT achievement_periods_pkey, ADD PRIMARY KEY (sirket_id, tur, donem);
ALTER TABLE payouts             DROP CONSTRAINT payouts_ay_fkey;
ALTER TABLE payout_runs         DROP CONSTRAINT payout_runs_pkey, ADD PRIMARY KEY (sirket_id, ay);
ALTER TABLE payouts             ADD CONSTRAINT payouts_ay_fkey FOREIGN KEY (sirket_id, ay) REFERENCES payout_runs(sirket_id, ay);
ALTER TABLE coffee_matches      DROP CONSTRAINT coffee_matches_hafta_fkey;
ALTER TABLE coffee_rounds       DROP CONSTRAINT coffee_rounds_pkey, ADD PRIMARY KEY (sirket_id, hafta);
ALTER TABLE coffee_matches      ADD CONSTRAINT coffee_matches_hafta_fkey FOREIGN KEY (sirket_id, hafta) REFERENCES coffee_rounds(sirket_id, hafta);
ALTER TABLE demo_days           DROP CONSTRAINT demo_days_pkey, ADD PRIMARY KEY (sirket_id, hafta);

DROP INDEX employees_eposta, holidays_tekil, leave_types_ad_tekil, api_clients_ad, system_alarms_acik,
           demo_entries_sira, questions_merak_hafta, sales_offerings_ad;
CREATE UNIQUE INDEX employees_eposta      ON employees (sirket_id, lower(eposta)) WHERE eposta IS NOT NULL;
CREATE UNIQUE INDEX holidays_tekil        ON holidays (sirket_id, tarih, ulke, coalesce(office_id, 0), ad);
CREATE UNIQUE INDEX leave_types_ad_tekil  ON leave_types (sirket_id, lower(ad)) WHERE aktif;
CREATE UNIQUE INDEX api_clients_ad        ON api_clients (sirket_id, lower(ad)) WHERE aktif;
CREATE UNIQUE INDEX system_alarms_acik    ON system_alarms (sirket_id, tur, hedef) WHERE bitis IS NULL;
CREATE UNIQUE INDEX demo_entries_sira     ON demo_entries (sirket_id, hafta, sira) WHERE sira IS NOT NULL;
CREATE UNIQUE INDEX questions_merak_hafta ON questions (sirket_id, hafta) WHERE tur = 'MERAK' AND gizlenme IS NULL;
CREATE UNIQUE INDEX sales_offerings_ad    ON sales_offerings (sirket_id, lower(ad));
-- Sign-in looks a person up by email in all companies.
CREATE INDEX employees_eposta_giris ON employees (lower(eposta)) WHERE eposta IS NOT NULL;
-- Scans by time that were the whole table are one company's now.
CREATE INDEX audit_log_sirket ON audit_log (sirket_id, zaman);
CREATE INDEX recompute_queue_sirket ON recompute_queue (sirket_id);

-- Invitation: a person joins a company only by accepting it.
CREATE TABLE company_invites (
    id          uuid PRIMARY KEY,
    sirket_id   uuid NOT NULL DEFAULT gtts_varsayilan_sirket() REFERENCES companies(id),
    eposta      text NOT NULL CHECK (char_length(eposta) BETWEEN 3 AND 254 AND eposta = lower(eposta)),
    birim_id    uuid NOT NULL REFERENCES org_units(id),
    davet_eden  uuid NOT NULL REFERENCES employees(id),
    zaman       timestamptz NOT NULL DEFAULT now(),
    bitis       timestamptz NOT NULL,
    durum       text NOT NULL DEFAULT 'BEKLIYOR' CHECK (durum IN ('BEKLIYOR', 'KABUL', 'RET', 'IPTAL')),
    karar_zamani timestamptz,
    employee_id uuid REFERENCES employees(id)
);
CREATE UNIQUE INDEX company_invites_acik ON company_invites (sirket_id, eposta) WHERE durum = 'BEKLIYOR';
CREATE INDEX company_invites_eposta ON company_invites (eposta) WHERE durum = 'BEKLIYOR';
GRANT SELECT, INSERT, UPDATE, DELETE ON company_invites TO gtts_app;
GRANT SELECT, DELETE ON company_invites TO gtts_imha;
GRANT SELECT, INSERT, UPDATE ON companies TO gtts_app;
GRANT SELECT ON companies TO gtts_kullanici;
REVOKE DELETE ON companies FROM gtts_imha;
GRANT SELECT ON companies TO gtts_imha;

ALTER TABLE companies ENABLE ROW LEVEL SECURITY;
CREATE POLICY sirket ON companies TO gtts_app, gtts_kullanici USING (id = gtts_sirket()) WITH CHECK (id = gtts_sirket());
CREATE POLICY imha ON companies FOR SELECT TO gtts_imha USING (true);

-- The rule itself. Tables that had no row security get it, with open policies that change nothing else.
DO $$
DECLARE
    t record;
BEGIN
    FOR t IN
        SELECT c.relname, c.relrowsecurity FROM pg_class c
        JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = 'sirket_id' AND NOT a.attisdropped
        WHERE c.relnamespace = current_schema()::regnamespace AND c.relkind IN ('r', 'p') AND NOT c.relispartition
        ORDER BY c.relname
    LOOP
        IF NOT t.relrowsecurity THEN
            EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t.relname);
            EXECUTE format('CREATE POLICY uygulama ON %I TO gtts_app, gtts_kullanici USING (true) WITH CHECK (true)', t.relname);
            EXECUTE format('CREATE POLICY imha ON %I TO gtts_imha USING (true) WITH CHECK (true)', t.relname);
        END IF;
        EXECUTE format('CREATE POLICY sirket ON %I AS RESTRICTIVE TO gtts_app, gtts_kullanici '
                       'USING (sirket_id = (SELECT gtts_sirket())) WITH CHECK (sirket_id = (SELECT gtts_sirket()))', t.relname);
    END LOOP;
END $$;

-- Views and SECURITY DEFINER functions run as the owner, past the policies. Their checks go person to person
-- through units, which never cross companies; only "HR sees everyone" does, so it is tied to the company here.
CREATE FUNCTION gtts_ik(sirket uuid) RETURNS boolean LANGUAGE sql STABLE AS $$
    SELECT gtts_ik() AND sirket = gtts_sirket()
$$;
GRANT EXECUTE ON FUNCTION gtts_sirket(), gtts_varsayilan_sirket(), gtts_ik(uuid) TO gtts_app, gtts_kullanici, gtts_imha;

CREATE OR REPLACE FUNCTION gtts_canli_gorur(izleyen uuid, hedef uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
    SELECT izleyen IS NOT NULL AND (
        izleyen = hedef
        OR (gtts_ik() AND EXISTS (SELECT 1 FROM employees h WHERE h.id = hedef AND h.sirket_id = gtts_sirket()))
        OR gtts_yonetir(izleyen, hedef, current_date)
        OR EXISTS (
            SELECT 1 FROM unit_memberships a JOIN unit_memberships b ON a.unit_id = b.unit_id
            WHERE a.employee_id = izleyen AND b.employee_id = hedef
              AND a.baslangic <= current_date AND (a.bitis IS NULL OR a.bitis > current_date)
              AND b.baslangic <= current_date AND (b.bitis IS NULL OR b.bitis > current_date)
        )
        OR EXISTS (
            SELECT 1 FROM employees e JOIN offices o ON o.id = e.office_id
            WHERE e.id = hedef AND o.mudur_id = izleyen
        )
    )
$$;
CREATE OR REPLACE FUNCTION gtts_canli_gorunenler() RETURNS SETOF uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
    SELECT e.id FROM employees e WHERE e.sirket_id = gtts_sirket() AND gtts_canli_gorur(gtts_izleyen(), e.id)
$$;

DO $$
DECLARE
    v record;
    tanim text;
BEGIN
    FOR v IN SELECT * FROM (VALUES
        ('mesai_ozetleri', 'gtts_ik(sirket_id)'), ('izin_gorunumu', 'gtts_ik(r.sirket_id)'), ('saha_gorunumu', 'gtts_ik(f.sirket_id)')
    ) AS x (ad, yeni)
    LOOP
        tanim := pg_get_viewdef(v.ad::regclass);
        IF position('gtts_ik()' IN tanim) = 0 THEN RAISE EXCEPTION '% içinde gtts_ik() yok', v.ad; END IF;
        EXECUTE format('CREATE OR REPLACE VIEW %I WITH (security_barrier) AS %s', v.ad, replace(tanim, 'gtts_ik()', v.yeni));
    END LOOP;
END $$;

-- Who is asking is not known yet: these answer only "which company", nothing else leaves them.
CREATE FUNCTION gtts_cihaz_sirketi(cihaz uuid) RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
    SELECT sirket_id FROM devices WHERE id = cihaz
$$;
CREATE FUNCTION gtts_api_sirketi(ozet text) RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
    SELECT sirket_id FROM api_clients WHERE anahtar_ozeti = ozet AND aktif
$$;
CREATE FUNCTION gtts_sirketler() RETURNS SETOF uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
    SELECT id FROM companies WHERE kapanis IS NULL ORDER BY kurulus, id
$$;
-- Companies of the people behind these emails (EKYP meetings).
CREATE FUNCTION gtts_eposta_sirketleri(epostalar text[]) RETURNS SETOF uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
    SELECT DISTINCT e.sirket_id FROM employees e JOIN companies c ON c.id = e.sirket_id AND c.kapanis IS NULL
    WHERE e.aktif AND lower(e.eposta) = ANY (epostalar)
$$;
-- Companies that already hold this EKYP meeting.
CREATE FUNCTION gtts_toplanti_sirketleri(toplanti text) RETURNS SETOF uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
    SELECT m.sirket_id FROM ekyp_meetings m JOIN companies c ON c.id = m.sirket_id AND c.kapanis IS NULL WHERE m.harici_id = toplanti
$$;
CREATE FUNCTION gtts_depo_kullanimi() RETURNS numeric
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
    SELECT coalesce(sum(boyut_bayt), 0) FROM attachments WHERE durum <> 'IMHA'
$$;
-- One verified EKYP email: where it belongs and where it is invited (the gateway asks at sign-in).
CREATE FUNCTION gtts_uyelikler(kisi text)
RETURNS TABLE (sirket_id uuid, sirket_adi text, tur text, crm_personel_id text, ad_soyad text, calisma_turu text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
    SELECT c.id, c.ad, c.tur, e.crm_personel_id, e.ad_soyad, e.calisma_turu
    FROM employees e JOIN companies c ON c.id = e.sirket_id
    WHERE lower(e.eposta) = lower(kisi) AND e.aktif AND c.kapanis IS NULL
    ORDER BY c.tur = 'KISISEL', c.kurulus, c.id
$$;
CREATE FUNCTION gtts_davetler(kisi text)
RETURNS TABLE (id uuid, sirket_id uuid, sirket_adi text, davet_eden text, bitis timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
    SELECT d.id, c.id, c.ad, coalesce(e.ad_soyad, ''), d.bitis
    FROM company_invites d JOIN companies c ON c.id = d.sirket_id JOIN employees e ON e.id = d.davet_eden
    WHERE d.eposta = lower(kisi) AND d.durum = 'BEKLIYOR' AND d.bitis > now() AND c.kapanis IS NULL
    ORDER BY d.zaman
$$;
-- How many companies of this kind the person has created (limit against abuse).
CREATE FUNCTION gtts_kurdugu_sirketler(kisi text, aranan_tur text) RETURNS integer
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
    SELECT count(*)::int FROM companies WHERE lower(kuran) = lower(kisi) AND tur = aranan_tur
$$;
DO $$
DECLARE
    f text;
BEGIN
    FOREACH f IN ARRAY ARRAY['gtts_cihaz_sirketi(uuid)', 'gtts_api_sirketi(text)', 'gtts_sirketler()', 'gtts_depo_kullanimi()', 'gtts_eposta_sirketleri(text[])', 'gtts_toplanti_sirketleri(text)',
                             'gtts_uyelikler(text)', 'gtts_davetler(text)', 'gtts_kurdugu_sirketler(text, text)'] LOOP
        EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f);
        EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO gtts_app', f);
    END LOOP;
END $$;

-- Not about companies: EKYP meetings could not drop a participant (routes/ekyp.ts deletes their invitation), the grant
-- was missing and the hook answered 500.
GRANT DELETE ON meeting_invites TO gtts_app;
