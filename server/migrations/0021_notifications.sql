-- Anlık bildirimler · şartname v2 → Günlük istisnalar ("anlık bildirim sonraki aşamadadır"); Resmi tatil
-- takvimi ("aralık ayında … İK'ya hatırlatma gönderir").
--
-- Bildirimler Zaman Servisinde üretilir ve iki kanaldan okunur: CRM (bildirim listesi, okundu) ve
-- ajan (tepsi masaüstü bildirimi; cihaz kendi imleciyle yenileri çeker). E-posta yoktur.
-- Aynı olay bir alıcıya bir kez bildirilir: (alici_id, anahtar) tekildir. 90 günden eski kayıtlar silinir.

CREATE TABLE notifications (
    id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    -- Ajanın imleci: alıcıya göre artan sıra.
    sira        bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
    alici_id    uuid NOT NULL REFERENCES employees(id),
    tur         text NOT NULL CHECK (tur IN ('ISTISNA', 'TATIL_TAKVIMI')),
    anahtar     text NOT NULL CHECK (char_length(anahtar) <= 300),
    baslik      text NOT NULL CHECK (char_length(baslik) BETWEEN 1 AND 200),
    govde       text NOT NULL CHECK (char_length(govde) <= 1000),
    -- CRM'in açacağı ekran ve parametreleri (ör. {"ekran":"istisnalar","tarih":"…","employee_id":"…"}).
    baglanti    jsonb NOT NULL DEFAULT '{}',
    olusturma   timestamptz NOT NULL DEFAULT now(),
    okundu      timestamptz,
    UNIQUE (alici_id, anahtar)
);
CREATE INDEX notifications_alici ON notifications (alici_id, sira DESC);

ALTER TABLE notifications ENABLE ROW LEVEL SECURITY;
CREATE POLICY sistem ON notifications TO gtts_app USING (true) WITH CHECK (true);
CREATE POLICY kullanici ON notifications FOR SELECT TO gtts_kullanici USING (alici_id = gtts_izleyen());
GRANT SELECT, INSERT, DELETE ON notifications TO gtts_app;
GRANT UPDATE (okundu) ON notifications TO gtts_app;
GRANT SELECT ON notifications TO gtts_kullanici;

-- İK rolü CRM token'ında gelir; arka plan işi İK'ya bildirim gönderebilsin diye son görülen değer
-- saklanır. 90 gündür İK rolüyle görülmeyen kişiye İK bildirimi gitmez.
ALTER TABLE employees ADD COLUMN ik_rolu_goruldu timestamptz;
GRANT UPDATE (ik_rolu_goruldu) ON employees TO gtts_app;
