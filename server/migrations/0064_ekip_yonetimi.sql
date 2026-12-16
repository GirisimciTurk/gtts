-- Running several teams (16 Dec 2026 decision): a team has administrators next to its head, and the EKYP management
-- account coordinates all teams without seeing their working hours.

-- Administrator: sees and manages the whole company like its head, but cannot hand the company over.
ALTER TABLE employees ADD COLUMN sirket_yoneticisi boolean NOT NULL DEFAULT false;

-- Suspended by the EKYP management: nobody gets in and computers stop recording; nothing is deleted.
ALTER TABLE companies ADD COLUMN askiya_alinma timestamptz, ADD COLUMN aski_gerekce text CHECK (char_length(aski_gerekce) <= 300);

-- The company unit of an administrator; used next to "units whose manager is ...".
CREATE FUNCTION gtts_yonettigi_kok(kisi uuid) RETURNS SETOF uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
    SELECT u.id FROM employees e JOIN org_units u ON u.sirket_id = e.sirket_id AND u.ust_birim_id IS NULL AND u.tur = 'SIRKET'
    WHERE e.id = kisi AND e.sirket_yoneticisi AND e.aktif
$$;
REVOKE ALL ON FUNCTION gtts_yonettigi_kok(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gtts_yonettigi_kok(uuid) TO gtts_app, gtts_kullanici;

CREATE OR REPLACE FUNCTION gtts_yonetir(izleyen uuid, hedef uuid, tarih date) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
    WITH RECURSIVE
    yetki AS (
        SELECT izleyen AS id
        UNION
        SELECT veren_id FROM delegations
        WHERE vekil_id = izleyen AND baslangic <= now() AND bitis > now() AND iptal_zamani IS NULL
    ),
    yonetilen AS (
        SELECT id FROM (
            SELECT u.id FROM org_units u WHERE u.yonetici_id IN (SELECT id FROM yetki)
            UNION ALL SELECT k FROM gtts_yonettigi_kok(izleyen) k
        ) tepe
        UNION
        SELECT c.id FROM org_units c JOIN yonetilen y ON c.ust_birim_id = y.id
    )
    SELECT izleyen IS NOT NULL AND EXISTS (
        SELECT 1 FROM unit_memberships m
        WHERE m.employee_id = hedef AND m.unit_id IN (SELECT id FROM yonetilen)
          AND m.baslangic <= tarih AND (m.bitis IS NULL OR m.bitis > tarih)
    )
$$;

-- The company and its top unit have one name; people see it when they choose a company.
CREATE FUNCTION gtts_sirket_adi() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    UPDATE companies SET ad = left(NEW.ad, 120) WHERE id = NEW.sirket_id AND ad IS DISTINCT FROM left(NEW.ad, 120);
    RETURN NULL;
END $$;
CREATE TRIGGER sirket_adi AFTER INSERT OR UPDATE OF ad ON org_units FOR EACH ROW
    WHEN (NEW.ust_birim_id IS NULL AND NEW.tur = 'SIRKET' AND NEW.ad <> '') EXECUTE FUNCTION gtts_sirket_adi();
UPDATE companies c SET ad = left(u.ad, 120) FROM org_units u
WHERE u.sirket_id = c.id AND u.ust_birim_id IS NULL AND u.tur = 'SIRKET' AND u.ad <> '' AND c.ad <> left(u.ad, 120);

-- Where an email belongs, now with the person's role there and whether the company is suspended.
DROP FUNCTION gtts_uyelikler(text);
CREATE FUNCTION gtts_uyelikler(kisi text)
RETURNS TABLE (sirket_id uuid, sirket_adi text, tur text, crm_personel_id text, ad_soyad text, calisma_turu text, yonetici boolean, askida boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
    SELECT c.id, c.ad, c.tur, e.crm_personel_id, e.ad_soyad, e.calisma_turu,
           e.sirket_yoneticisi OR EXISTS (SELECT 1 FROM org_units u WHERE u.sirket_id = c.id AND u.ust_birim_id IS NULL AND u.tur = 'SIRKET' AND u.yonetici_id = e.id),
           c.askiya_alinma IS NOT NULL
    FROM employees e JOIN companies c ON c.id = e.sirket_id
    WHERE lower(e.eposta) = lower(kisi) AND e.aktif AND c.kapanis IS NULL
    ORDER BY c.askiya_alinma IS NOT NULL, c.tur = 'KISISEL', c.kurulus, c.id
$$;

-- All teams for the EKYP management: size and last sign of life, never working hours. Personal spaces are only counted.
CREATE FUNCTION gtts_ekipler()
RETURNS TABLE (id uuid, ad text, kurulus timestamptz, askiya_alinma timestamptz, aski_gerekce text, sahip_id uuid, sahip_ad text, sahip_eposta text,
               kisi integer, yonetici integer, cihaz integer, davet integer, son_baglanti timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
    SELECT c.id, c.ad, c.kurulus, c.askiya_alinma, c.aski_gerekce, s.id, s.ad_soyad, s.eposta,
           (SELECT count(*)::int FROM employees e WHERE e.sirket_id = c.id AND e.aktif),
           (SELECT count(*)::int FROM employees e WHERE e.sirket_id = c.id AND e.aktif AND (e.sirket_yoneticisi OR e.id = s.id)),
           (SELECT count(*)::int FROM devices d WHERE d.sirket_id = c.id AND d.aktif AND d.silinme_zamani IS NULL),
           (SELECT count(*)::int FROM company_invites i WHERE i.sirket_id = c.id AND i.durum = 'BEKLIYOR' AND i.bitis > now()),
           (SELECT max(d.son_baglanti) FROM devices d WHERE d.sirket_id = c.id AND d.silinme_zamani IS NULL)
    FROM companies c
    LEFT JOIN org_units u ON u.sirket_id = c.id AND u.ust_birim_id IS NULL AND u.tur = 'SIRKET'
    LEFT JOIN employees s ON s.id = u.yonetici_id
    WHERE c.tur = 'SIRKET' AND c.kapanis IS NULL
    ORDER BY c.kurulus, c.id
$$;
CREATE FUNCTION gtts_kisisel_alan_sayisi() RETURNS integer
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
    SELECT count(*)::int FROM companies WHERE tur = 'KISISEL' AND kapanis IS NULL
$$;
REVOKE ALL ON FUNCTION gtts_uyelikler(text), gtts_ekipler(), gtts_kisisel_alan_sayisi() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gtts_uyelikler(text), gtts_ekipler(), gtts_kisisel_alan_sayisi() TO gtts_app;
