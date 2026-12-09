-- İş başına sabit ücret (kullanıcı kararı, 9 Aralık 2026): uzaktan çalışan serbest uzmana bir iş için anlaşılan
-- sabit tutar ödenir (ör. "Fatura modülü 800 USD"). Ücret görev kartındadır: Pod Lideri (kartı düzenleyebilen,
-- atanan kişi değil) serbest uzmanın kartına koyar. Ara teslimler projedeki ayrı kartlardır; her kartın teslimi
-- onaylanınca ücreti hakedişe girer (SABIT_UCRET kalemi, src/payouts.ts).
--
-- Ücret iş başlamadan anlaşılır: kartta onay bekleyen ya da onaylanan beyan varken değişmez (src/routes/tasks.ts).
-- Teslim onaylanınca kartın o anki ücreti beyana kilitlenir (story point gibi; onaylanan beyan değişmez). Sabit
-- ücretli kartta saat ve story point primi ayrıca ödenmez (anlaşılan tutar işi kapsar); kupa ve Başarı Puanı
-- ödülleri ayrıca ödenir. Açık Görev kartının ücreti ilandaki ödüldür, karta sabit ücret konmaz.

ALTER TABLE tasks
    ADD COLUMN sabit_ucret             numeric(12, 2) CHECK (sabit_ucret > 0 AND sabit_ucret <= 100000),
    ADD COLUMN sabit_ucret_para_birimi text CHECK (sabit_ucret_para_birimi IN ('USD', 'EUR', 'TRY')),
    ADD CONSTRAINT tasks_sabit_ucret_para_birimi CHECK ((sabit_ucret IS NULL) = (sabit_ucret_para_birimi IS NULL));

ALTER TABLE work_declarations
    ADD COLUMN sabit_ucret             numeric(12, 2) CHECK (sabit_ucret > 0),
    ADD COLUMN sabit_ucret_para_birimi text CHECK (sabit_ucret_para_birimi IN ('USD', 'EUR', 'TRY')),
    ADD CONSTRAINT work_declarations_sabit_ucret CHECK (
        (sabit_ucret IS NULL) = (sabit_ucret_para_birimi IS NULL)
        AND (sabit_ucret IS NULL OR (teslim AND durum = 'ONAYLANDI')));
GRANT UPDATE (sabit_ucret, sabit_ucret_para_birimi) ON work_declarations TO gtts_app;

ALTER TABLE payout_lines DROP CONSTRAINT payout_lines_kalem_check;
ALTER TABLE payout_lines ADD CONSTRAINT payout_lines_kalem_check
    CHECK (kalem IN ('SAAT', 'STORY_POINT', 'KUPA', 'ACIK_GOREV', 'BASARI_ODULU', 'SABIT_UCRET'));
