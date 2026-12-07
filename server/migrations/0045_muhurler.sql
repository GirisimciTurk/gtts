-- Günlük mühür (kurcalanmazlık kanıtı): her UTC günü için o gün yazılan ajan olaylarının, denetim kaydı
-- satırlarının ve eklerin özeti çıkarılır, önceki günün köküne zincirlenir ve (TSA_URL tanımlıysa) RFC 3161
-- zaman damgası alınır. Sonradan bir satır değiştirilir, silinir ya da araya eklenirse o günün yeniden
-- hesaplanan özeti mühürdekiyle tutmaz; mühürün kendisi değiştirilirse zincir ve zaman damgası tutmaz.
-- Ayrıntı: src/evidence/seal.ts.
--
-- icerik: satır satır, sıralı ("olay <calisan> <sayi> <ozet>", "denetim <id> <hedef> <ozet>",
--   "ek <id> <calisan> <ozet>"); kok = sha256(onceki_kok + "\n" + icerik), onaltılık.
-- Kişi bazında imhada o kişinin satırları silinir; doğrulama bunları "imha" diye ayırır, öbür satırlar
-- ve zincir doğrulanmaya devam eder.
CREATE TABLE evidence_seals (
    gun            date PRIMARY KEY,
    onceki_kok     char(64) NOT NULL,
    icerik         text NOT NULL,
    kok            char(64) NOT NULL UNIQUE,
    olay_sayisi    integer NOT NULL,
    denetim_sayisi integer NOT NULL,
    ek_sayisi      integer NOT NULL,
    olusturma      timestamptz NOT NULL DEFAULT now(),
    -- RFC 3161 TimeStampToken (DER); mesaj özeti kökün kendisi (SHA-256).
    zaman_damgasi  bytea,
    damga_zamani   timestamptz,
    damga_kaynagi  text
);

-- Mühür değişmez: uygulama yalnızca ekler ve zaman damgası boşsa bir kez doldurur. İmha rolü de silemez.
GRANT SELECT, INSERT ON evidence_seals TO gtts_app;
GRANT UPDATE (zaman_damgasi, damga_zamani, damga_kaynagi) ON evidence_seals TO gtts_app;
REVOKE DELETE ON evidence_seals FROM gtts_imha;

CREATE FUNCTION gtts_muhur_degismez() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF OLD.zaman_damgasi IS NOT NULL THEN
        RAISE EXCEPTION 'mühürün zaman damgası değiştirilemez';
    END IF;
    IF NEW.gun <> OLD.gun OR NEW.onceki_kok <> OLD.onceki_kok OR NEW.icerik <> OLD.icerik OR NEW.kok <> OLD.kok THEN
        RAISE EXCEPTION 'mühür değiştirilemez';
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER evidence_seals_degismez BEFORE UPDATE ON evidence_seals
    FOR EACH ROW EXECUTE FUNCTION gtts_muhur_degismez();
CREATE FUNCTION gtts_muhur_silinmez() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'mühür silinemez';
END $$;
CREATE TRIGGER evidence_seals_silinmez BEFORE DELETE OR TRUNCATE ON evidence_seals
    FOR EACH STATEMENT EXECUTE FUNCTION gtts_muhur_silinmez();

-- Günlük mühür sorguları için.
CREATE INDEX audit_log_zaman ON audit_log (zaman);
CREATE INDEX attachments_yukleme_zamani ON attachments (yukleme_zamani);
