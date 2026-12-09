-- Dış pazarlamacı (kullanıcı kararı, 9 Aralık 2026), 3. aşama: tahsilat ve komisyon.
--
--   - Müşteriden tahsil edilen tutarı muhasebe (MUHASEBE yetkisi) onaylı satışa girer; para gelmeden komisyon doğmaz.
--   - Komisyon = tahsilat × satışa onayda kilitlenen oran. Tahsilat günü hakediş kesimine girer (KOMISYON kalemi,
--     src/payouts.ts); pazarlamacı hakedişi hizmet bedelidir (fatura), serbest uzman gibi ödeme profili ve vergi kaydı
--     doğrulanmadan bekletilir.
--   - Tahsilatlar satış bedelini aşamaz. Hakedişe girip ödenen tahsilat silinmez; tahsilatı olan satış iptal edilmez.
--   - Pazarlamacı Başarı Puanı ödüllerine katılmaz (1. aşama kararı): türü sonradan pazarlamacıya çevrilen kişinin
--     dönem içinde kalan kalemleri ödül üretmez (src/achievements.ts).

CREATE TABLE marketing_collections (
    id            uuid PRIMARY KEY,
    satis_id      uuid NOT NULL REFERENCES marketing_sales(id),
    tutar         numeric(14, 2) NOT NULL CHECK (tutar > 0),
    -- Satışın para birimi.
    para_birimi   text NOT NULL CHECK (para_birimi IN ('USD', 'EUR', 'TRY')),
    tahsil_tarihi date NOT NULL,
    aciklama      text NOT NULL DEFAULT '' CHECK (char_length(aciklama) <= 500),
    giren_id      uuid NOT NULL REFERENCES employees(id),
    zaman         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX marketing_collections_satis ON marketing_collections (satis_id);

GRANT SELECT, INSERT, DELETE ON marketing_collections TO gtts_app;
ALTER TABLE marketing_collections ENABLE ROW LEVEL SECURITY;
CREATE POLICY sistem ON marketing_collections TO gtts_app USING (true) WITH CHECK (true);
-- Kişi bazında imha: tahsilat şirketin mali kaydıdır, kalır (giren başkasının kaydında).
CREATE POLICY imha ON marketing_collections TO gtts_imha USING (true) WITH CHECK (true);

ALTER TABLE payout_lines DROP CONSTRAINT payout_lines_kalem_check;
ALTER TABLE payout_lines ADD CONSTRAINT payout_lines_kalem_check
    CHECK (kalem IN ('SAAT', 'STORY_POINT', 'KUPA', 'ACIK_GOREV', 'BASARI_ODULU', 'SABIT_UCRET', 'KOMISYON'));

ALTER TABLE payouts DROP CONSTRAINT payouts_calisma_turu_check;
ALTER TABLE payouts ADD CONSTRAINT payouts_calisma_turu_check CHECK (calisma_turu IN ('TAM_ZAMANLI', 'SERBEST', 'PAZARLAMACI'));
