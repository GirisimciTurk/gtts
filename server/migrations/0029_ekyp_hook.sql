-- EKYP toplantı webhook'u (POST /hooks/ekyp) · şartname v2 → Toplantılar → EKYP'den otomatik aktarım.
--
-- EKYP bir toplantı oluşunca, değişince ya da iptal edilince toplantının son hâlini gönderir. Zaman
-- Servisi düzenleyeni ve katılımcıları şirket e-postasıyla çalışana eşler; reddetmeyen her çalışan
-- için calendar_events'e kaynak = 'ekyp' satırı yazılır (hesaplamada TOPLANTI, mola penceresi açılmaz).
-- Başlık, açıklama ve ekler alınmaz.

-- Toplantının son alınan hâli: geç gelen eski bir değişiklik yenisinin üzerine yazılmaz.
CREATE TABLE ekyp_meetings (
    harici_id         text PRIMARY KEY CHECK (char_length(harici_id) BETWEEN 1 AND 200),
    seri_id           text CHECK (char_length(seri_id) BETWEEN 1 AND 200),
    baslangic         timestamptz NOT NULL,
    bitis             timestamptz NOT NULL,
    iptal             boolean NOT NULL DEFAULT false,
    degisiklik_zamani timestamptz NOT NULL,
    alinma            timestamptz NOT NULL DEFAULT now(),
    CHECK (bitis > baslangic)
);

-- Aynı olay (yeniden deneme) bir kez işlenir; 30 günden eskiler hesaplama işinde silinir.
CREATE TABLE ekyp_hook_events (
    olay_id uuid PRIMARY KEY,
    alinma  timestamptz NOT NULL DEFAULT now()
);

-- Tekrarlayan toplantının serisi: çalışanın verdiği etiket serinin sonraki toplantılarına aktarılır.
ALTER TABLE calendar_events ADD COLUMN seri_id text;
CREATE INDEX calendar_events_seri ON calendar_events (employee_id, seri_id, baslangic) WHERE seri_id IS NOT NULL;
CREATE INDEX calendar_events_harici ON calendar_events (kaynak, harici_id);

ALTER TABLE ekyp_meetings ENABLE ROW LEVEL SECURITY;
ALTER TABLE ekyp_hook_events ENABLE ROW LEVEL SECURITY;
CREATE POLICY sistem ON ekyp_meetings TO gtts_app USING (true) WITH CHECK (true);
CREATE POLICY sistem ON ekyp_hook_events TO gtts_app USING (true) WITH CHECK (true);
GRANT SELECT, INSERT, UPDATE ON ekyp_meetings TO gtts_app;
GRANT SELECT, INSERT, DELETE ON ekyp_hook_events TO gtts_app;
