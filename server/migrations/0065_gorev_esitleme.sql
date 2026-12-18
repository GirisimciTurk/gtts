-- Two-way task sync with verimx7 (Vikunja) through the EKYP backend (18 Dec 2026 decision).
--
-- Inbound: POST /hooks/ekyp/gorev writes one SyncHUB task per assignee ("copy"), keyed by (sirket_id, harici_id,
-- atanan_id); verimx7 projects become SyncHUB projects under the company's top unit. Those writes run with the
-- transaction-local setting `gtts.esitleme = 'ekyp'`, so the triggers below do not send them back (no echo).
-- Outbound: triggers on tasks and daily_plan_items fill task_sync_outbox; a short-interval job (src/jobs/task-sync.ts)
-- signs and sends each row to EKYP (POST /v1/hooks/synchub/gorev), retrying with backoff.

ALTER TABLE tasks
    ADD COLUMN harici_id         text CHECK (char_length(harici_id) BETWEEN 1 AND 200),
    ADD COLUMN son_tarih         timestamptz,
    ADD COLUMN oncelik           smallint NOT NULL DEFAULT 0 CHECK (oncelik BETWEEN 0 AND 5),
    -- verimx7 `updated` of the last applied change: an older change arriving late is ignored.
    ADD COLUMN harici_degisiklik timestamptz;
CREATE UNIQUE INDEX tasks_harici ON tasks (sirket_id, harici_id, atanan_id) WHERE harici_id IS NOT NULL;

ALTER TABLE projects ADD COLUMN harici_id text CHECK (char_length(harici_id) BETWEEN 1 AND 200);
CREATE UNIQUE INDEX projects_harici ON projects (sirket_id, harici_id) WHERE harici_id IS NOT NULL;

CREATE TABLE task_sync_outbox (
    id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    sirket_id      uuid NOT NULL DEFAULT gtts_varsayilan_sirket() REFERENCES companies(id),
    -- Send order within one task: an event waits for the earlier ones of the same task.
    sira           bigint GENERATED ALWAYS AS IDENTITY,
    olay_id        uuid NOT NULL DEFAULT gen_random_uuid(),
    task_id        uuid NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    eylem          text NOT NULL CHECK (eylem IN ('TAMAMLA', 'AC', 'YAPILIYOR', 'BLOKE', 'BIRAK', 'OLUSTUR')),
    -- The request body without harici_id (filled in when sent: OLUSTUR may still be on its way).
    govde          jsonb NOT NULL,
    -- Transaction that queued it: one AC per transaction (see gtts_esitleme_ekle).
    islem          bigint NOT NULL DEFAULT txid_current(),
    deneme         smallint NOT NULL DEFAULT 0,
    sonraki_deneme timestamptz NOT NULL DEFAULT now(),
    son_hata       text CHECK (char_length(son_hata) <= 1000),
    durum          text NOT NULL DEFAULT 'BEKLIYOR' CHECK (durum IN ('BEKLIYOR', 'GONDERILDI', 'REDDEDILDI')),
    olusturma      timestamptz NOT NULL DEFAULT now(),
    gonderilme     timestamptz,
    UNIQUE (sirket_id, olay_id)
);
CREATE INDEX task_sync_outbox_bekleyen ON task_sync_outbox (sirket_id, sonraki_deneme) WHERE durum = 'BEKLIYOR';
CREATE INDEX task_sync_outbox_gorev ON task_sync_outbox (task_id, sira);
CREATE INDEX task_sync_outbox_eski ON task_sync_outbox (sirket_id, olusturma);

ALTER TABLE task_sync_outbox ENABLE ROW LEVEL SECURITY;
CREATE POLICY uygulama ON task_sync_outbox TO gtts_app, gtts_kullanici USING (true) WITH CHECK (true);
CREATE POLICY imha ON task_sync_outbox TO gtts_imha USING (true) WITH CHECK (true);
CREATE POLICY sirket ON task_sync_outbox AS RESTRICTIVE TO gtts_app, gtts_kullanici
    USING (sirket_id = (SELECT gtts_sirket())) WITH CHECK (sirket_id = (SELECT gtts_sirket()));
GRANT SELECT, INSERT, UPDATE, DELETE ON task_sync_outbox TO gtts_app;
GRANT SELECT, DELETE ON task_sync_outbox TO gtts_imha;

-- Queues one event for a task. Only tasks that are in verimx7 (harici_id) or on their way there (OLUSTUR queued);
-- nothing when the write comes from the inbound hook, or when the person has no email (EKYP knows people by email).
CREATE FUNCTION gtts_esitleme_ekle(gorev uuid, eylem text, ek jsonb DEFAULT '{}'::jsonb) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
    t record;
BEGIN
    IF coalesce(current_setting('gtts.esitleme', true), '') = 'ekyp' THEN RETURN; END IF;
    -- The person is the assignee (it is their copy); a task created for someone else is created by its creator.
    SELECT x.id, x.sirket_id, x.harici_id, x.baslik, lower(e.eposta) AS eposta, lower(c.eposta) AS olusturan,
           p.harici_id AS proje_harici_id
      INTO t
      FROM tasks x JOIN employees e ON e.id = x.atanan_id LEFT JOIN employees c ON c.id = x.olusturan_id
      LEFT JOIN projects p ON p.id = x.proje_id
     WHERE x.id = gorev;
    IF NOT FOUND OR t.eposta IS NULL THEN RETURN; END IF;
    IF eylem = 'OLUSTUR' THEN
        IF t.harici_id IS NOT NULL OR t.proje_harici_id IS NULL THEN RETURN; END IF;
        ek := jsonb_build_object('olustur', jsonb_build_object('proje_harici_id', t.proje_harici_id, 'baslik', left(t.baslik, 250), 'atanan', t.eposta));
    ELSIF t.harici_id IS NULL AND NOT EXISTS (
        SELECT 1 FROM task_sync_outbox o WHERE o.task_id = gorev AND o.eylem = 'OLUSTUR' AND o.durum <> 'REDDEDILDI') THEN
        RETURN;
    END IF;
    -- Reopening is sent once per transaction: closing the day may reopen a task right after marking it blocked
    -- (the BLOKE trigger queues AC first, so EKYP removes the old label before putting the new one).
    IF eylem = 'AC' AND EXISTS (
        SELECT 1 FROM task_sync_outbox o WHERE o.task_id = gorev AND o.eylem = 'AC' AND o.islem = txid_current()) THEN
        RETURN;
    END IF;
    INSERT INTO task_sync_outbox (sirket_id, task_id, eylem, govde)
    VALUES (t.sirket_id, gorev, eylem,
            jsonb_build_object('zaman', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
                               'kisi', CASE WHEN eylem = 'OLUSTUR' THEN coalesce(t.olusturan, t.eposta) ELSE t.eposta END,
                               'eylem', eylem) || ek);
END $$;

CREATE FUNCTION gtts_esitleme_gorev() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'INSERT' THEN
        IF NEW.harici_id IS NULL AND NEW.proje_id IS NOT NULL AND NEW.durum = 'ACIK' THEN
            PERFORM gtts_esitleme_ekle(NEW.id, 'OLUSTUR');
        END IF;
    ELSIF NEW.durum IS DISTINCT FROM OLD.durum THEN
        IF NEW.durum = 'TAMAMLANDI' THEN
            PERFORM gtts_esitleme_ekle(NEW.id, 'TAMAMLA');
        ELSIF NEW.durum = 'ACIK' AND OLD.durum = 'TAMAMLANDI' THEN
            PERFORM gtts_esitleme_ekle(NEW.id, 'AC');
        ELSIF NEW.durum = 'IPTAL' THEN
            PERFORM gtts_esitleme_ekle(NEW.id, 'BIRAK');
        END IF;
    END IF;
    RETURN NULL;
END $$;
CREATE TRIGGER tasks_esitleme AFTER INSERT OR UPDATE OF durum ON tasks
    FOR EACH ROW EXECUTE FUNCTION gtts_esitleme_gorev();

CREATE FUNCTION gtts_esitleme_plan() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    gun date;
    bugun date;
    gorev_durumu text;
BEGIN
    SELECT p.is_gunu, ((now() AT TIME ZONE e.saat_dilimi) - interval '5 hours')::date, t.durum
      INTO gun, bugun, gorev_durumu
      FROM daily_plans p JOIN employees e ON e.id = p.employee_id JOIN tasks t ON t.id = NEW.task_id
     WHERE p.id = NEW.plan_id;
    IF NOT FOUND THEN RETURN NULL; END IF;
    -- Put into today's plan: "doing" on the verimx7 board.
    IF NEW.planli AND (TG_OP = 'INSERT' OR NOT OLD.planli) AND gun = bugun AND gorev_durumu = 'ACIK' THEN
        PERFORM gtts_esitleme_ekle(NEW.task_id, 'YAPILIYOR');
    END IF;
    IF NEW.durum = 'BLOKE' AND (TG_OP = 'INSERT' OR OLD.durum IS DISTINCT FROM 'BLOKE') THEN
        IF gorev_durumu = 'TAMAMLANDI' THEN PERFORM gtts_esitleme_ekle(NEW.task_id, 'AC'); END IF;
        PERFORM gtts_esitleme_ekle(NEW.task_id, 'BLOKE',
            jsonb_build_object('bloke_nedeni', left(coalesce(nullif(btrim(NEW.bloke_nedeni), ''), 'Bloke'), 500)));
    END IF;
    RETURN NULL;
END $$;
CREATE TRIGGER daily_plan_items_esitleme AFTER INSERT OR UPDATE OF planli, durum ON daily_plan_items
    FOR EACH ROW EXECUTE FUNCTION gtts_esitleme_plan();

-- Companies that hold copies of this verimx7 task (an assignee removed everywhere still has to be cancelled).
CREATE FUNCTION gtts_gorev_sirketleri(gorev text) RETURNS SETOF uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
    SELECT DISTINCT t.sirket_id FROM tasks t JOIN companies c ON c.id = t.sirket_id AND c.kapanis IS NULL WHERE t.harici_id = gorev
$$;
-- Companies with events due to be sent (the sender runs every few seconds; it should not visit every company).
CREATE FUNCTION gtts_esitleme_sirketleri(an timestamptz) RETURNS SETOF uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
    SELECT DISTINCT o.sirket_id FROM task_sync_outbox o JOIN companies c ON c.id = o.sirket_id AND c.kapanis IS NULL
    WHERE o.durum = 'BEKLIYOR' AND o.sonraki_deneme <= an
$$;
REVOKE ALL ON FUNCTION gtts_gorev_sirketleri(text), gtts_esitleme_sirketleri(timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gtts_gorev_sirketleri(text), gtts_esitleme_sirketleri(timestamptz) TO gtts_app;
