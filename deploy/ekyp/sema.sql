-- Turns a restored SyncHUB database (everything in `public`) into the layout of the shared database: own schema
-- `synchub`, extension left in `public`. Runs in a throwaway copy, never in a live database (veritabani.sh).
\set ON_ERROR_STOP on
BEGIN;
ALTER SCHEMA public RENAME TO synchub;
ALTER SCHEMA synchub OWNER TO gtts_owner;
CREATE SCHEMA public;
ALTER EXTENSION btree_gist SET SCHEMA public;
-- Functions pinned to `public` (SECURITY DEFINER ones) are pinned to the new schema.
DO $$
DECLARE f record;
BEGIN
    FOR f IN SELECT p.oid::regprocedure AS imza FROM pg_proc p
             WHERE p.pronamespace = 'synchub'::regnamespace AND 'search_path=public' = ANY (p.proconfig)
    LOOP
        EXECUTE format('ALTER FUNCTION %s SET search_path = synchub', f.imza);
    END LOOP;
    IF EXISTS (SELECT 1 FROM pg_proc p WHERE p.pronamespace = 'synchub'::regnamespace
               AND p.prosecdef AND NOT coalesce('search_path=synchub' = ANY (p.proconfig), false)) THEN
        RAISE EXCEPTION 'search_path''i synchub olmayan SECURITY DEFINER fonksiyon kaldı';
    END IF;
END $$;
COMMIT;
