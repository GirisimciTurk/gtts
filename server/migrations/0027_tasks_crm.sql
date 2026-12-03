-- Görev listesi ve proje listesi (CRM) · şartname v2 → Görev ve zaman katmanı ("Görevleri kim açar ve
-- atar": atanan kişiye ajan ve CRM bildirimi gider; tamamlanan görevler açık listeden kalkar).

ALTER TABLE tasks ADD COLUMN tamamlanma_zamani timestamptz;
-- Akşam raporuyla kapanmış eski görevler: kapanış anı bilinmiyor, açılış anı yazılır.
UPDATE tasks SET tamamlanma_zamani = olusturma_zamani WHERE durum = 'TAMAMLANDI';
-- Tamamlanma anı durumla birlikte tutulur: hangi yoldan kapanırsa kapansın (CRM, akşam raporu).
CREATE FUNCTION gtts_gorev_tamamlanma() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.durum = 'TAMAMLANDI' THEN
        IF TG_OP = 'INSERT' OR OLD.durum <> 'TAMAMLANDI' THEN
            NEW.tamamlanma_zamani := coalesce(NEW.tamamlanma_zamani, now());
        ELSE
            NEW.tamamlanma_zamani := coalesce(NEW.tamamlanma_zamani, OLD.tamamlanma_zamani, now());
        END IF;
    ELSE
        NEW.tamamlanma_zamani := NULL;
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER tasks_tamamlanma BEFORE INSERT OR UPDATE OF durum, tamamlanma_zamani ON tasks
    FOR EACH ROW EXECUTE FUNCTION gtts_gorev_tamamlanma();

-- Liste: atanan ya da açan kişiye göre, yeniden eskiye.
CREATE INDEX tasks_atanan ON tasks (atanan_id, olusturma_zamani DESC);
CREATE INDEX tasks_olusturan ON tasks (olusturan_id) WHERE olusturan_id <> atanan_id;
CREATE INDEX projects_unit ON projects (unit_id);
CREATE UNIQUE INDEX projects_unit_ad ON projects (unit_id, lower(ad));

-- Görev ataması bildirimi.
ALTER TABLE notifications DROP CONSTRAINT notifications_tur_check;
ALTER TABLE notifications ADD CONSTRAINT notifications_tur_check CHECK (tur IN ('ISTISNA', 'TATIL_TAKVIMI', 'TOPLANTI', 'GOREV'));
