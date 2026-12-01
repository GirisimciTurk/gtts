-- Vekaletin CRM'den aktarımı · şartname v2 → Kim neyi görür, kural 6 ("Vekalet, süre bitince
-- kendiliğinden sona erer ve denetim kaydına yazılır") ve Denetim kaydı ("Rol, yetki ve vekalet değişiklikleri").
--
-- CRM her vekaleti kendi kimliğiyle gönderir. İptal satırı silmez (denetim için kalır), iptal_zamani
-- yazılır ve vekalet o andan itibaren geçersizdir. Süresi biten vekaletler günlük işte denetim kaydına geçer.

ALTER TABLE delegations
    ADD COLUMN crm_vekalet_id text UNIQUE,
    ADD COLUMN iptal_zamani timestamptz,
    ADD COLUMN sona_erme_kaydedildi boolean NOT NULL DEFAULT false;
CREATE INDEX delegations_vekil ON delegations (vekil_id, bitis) WHERE iptal_zamani IS NULL;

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
        SELECT u.id FROM org_units u WHERE u.yonetici_id IN (SELECT id FROM yetki)
        UNION
        SELECT c.id FROM org_units c JOIN yonetilen y ON c.ust_birim_id = y.id
    )
    SELECT izleyen IS NOT NULL AND EXISTS (
        SELECT 1 FROM unit_memberships m
        WHERE m.employee_id = hedef AND m.unit_id IN (SELECT id FROM yonetilen)
          AND m.baslangic <= tarih AND (m.bitis IS NULL OR m.bitis > tarih)
    )
$$;
