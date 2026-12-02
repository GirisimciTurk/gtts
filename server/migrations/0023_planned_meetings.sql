-- Planlanan toplantılar (karar: 2 Aralık 2026, toplantılar GTTS'te de planlanır). Şartname v2 →
-- Toplantılar: EKYP webhook'u gelene kadar ileri tarihli toplantı ajandan planlanır.
--
-- Düzenleyen tarih, saat, süre, katılımcılar ve isteğe bağlı başlık girer. Katılımcılar daveti
-- kabul ya da reddeder. Düzenleyen ve kabul eden her katılımcı için calendar_events'e
-- kaynak = 'plan' satırı yazılır; böylece toplantı, EKYP toplantıları gibi hesaplamada TOPLANTI
-- sayılır ve o sırada mola penceresi açılmaz. Başlık yalnızca düzenleyen ve katılımcılara görünür.
-- Toplantı başlamadan iptal edilebilir; başladıktan sonra iptal ve ret yoktur (kayıt hesaba girmiştir).

CREATE TABLE meetings (
    id            uuid PRIMARY KEY,
    duzenleyen_id uuid NOT NULL REFERENCES employees(id),
    baslik        text CHECK (char_length(baslik) BETWEEN 1 AND 200),
    baslangic     timestamptz NOT NULL,
    bitis         timestamptz NOT NULL,
    olusturma     timestamptz NOT NULL DEFAULT now(),
    iptal_zamani  timestamptz,
    CHECK (bitis > baslangic AND bitis - baslangic <= interval '8 hours')
);
CREATE INDEX meetings_baslangic ON meetings (baslangic) WHERE iptal_zamani IS NULL;
CREATE INDEX meetings_duzenleyen ON meetings (duzenleyen_id, baslangic);

CREATE TABLE meeting_attendees (
    meeting_id   uuid NOT NULL REFERENCES meetings(id),
    employee_id  uuid NOT NULL REFERENCES employees(id),
    yanit        text NOT NULL DEFAULT 'BEKLIYOR' CHECK (yanit IN ('BEKLIYOR', 'KATILIYOR', 'KATILMIYOR')),
    yanit_zamani timestamptz,
    PRIMARY KEY (meeting_id, employee_id)
);
CREATE INDEX meeting_attendees_calisan ON meeting_attendees (employee_id);

ALTER TABLE meetings ENABLE ROW LEVEL SECURITY;
ALTER TABLE meeting_attendees ENABLE ROW LEVEL SECURITY;
CREATE POLICY sistem ON meetings TO gtts_app USING (true) WITH CHECK (true);
CREATE POLICY sistem ON meeting_attendees TO gtts_app USING (true) WITH CHECK (true);
GRANT SELECT, INSERT ON meetings TO gtts_app;
GRANT UPDATE (iptal_zamani) ON meetings TO gtts_app;
GRANT SELECT, INSERT ON meeting_attendees TO gtts_app;
GRANT UPDATE (yanit, yanit_zamani) ON meeting_attendees TO gtts_app;

-- Kabul edilen planlı toplantı takvime 'plan' kaynağıyla yazılır; ret ya da iptal (başlamadan önce) satırı siler.
ALTER TABLE calendar_events DROP CONSTRAINT calendar_events_kaynak_check;
ALTER TABLE calendar_events ADD CONSTRAINT calendar_events_kaynak_check CHECK (kaynak IN ('ajan', 'ekyp', 'plan'));
GRANT DELETE ON calendar_events TO gtts_app;

-- Toplantı daveti, iptali ve yanıtları bildirim olarak gider.
ALTER TABLE notifications DROP CONSTRAINT notifications_tur_check;
ALTER TABLE notifications ADD CONSTRAINT notifications_tur_check CHECK (tur IN ('ISTISNA', 'TATIL_TAKVIMI', 'TOPLANTI'));
