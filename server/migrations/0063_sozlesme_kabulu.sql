-- The data processing agreement (KVKK m.12) the founder accepted for the company, kept as proof.
-- Empty: the first company (it runs SyncHUB itself), personal spaces and companies from before 16 December 2026.
ALTER TABLE companies
    ADD COLUMN sozlesme_surumu text CHECK (char_length(sozlesme_surumu) <= 20),
    ADD COLUMN sozlesme_zamani timestamptz,
    ADD CONSTRAINT companies_sozlesme CHECK ((sozlesme_surumu IS NULL) = (sozlesme_zamani IS NULL));
