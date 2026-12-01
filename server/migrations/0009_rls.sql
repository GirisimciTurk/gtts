-- Satır düzeyi güvenlik ve aylık bölüm işi · şartname v2 → Organizasyon hiyerarşisi → Teknik uygulama;
-- Güvenlik → Kapsam kontrolü ("Bu kontrol, PostgreSQL satır düzeyi güvenliği (RLS) ile veritabanında
-- da uygulanır. … API'de bir hata olsa bile veritabanı başka bir departmanın verisini döndürmez.")
--
-- CRM kullanıcısı adına yapılan sorgular bir işlem içinde `SET LOCAL ROLE gtts_kullanici` ile bu
-- role geçer ve izleyeni `gtts.kullanici` (çalışan kimliği) ve `gtts.ik` ayarlarıyla bildirir.
-- Ajan, senkronizasyon ve zamanlanmış işler `gtts_app` rolüyle çalışır; onların politikası her şeye
-- izin verir. Tablo sahibi (migration) RLS'den muaftır.

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'gtts_kullanici') THEN
        CREATE ROLE gtts_kullanici NOLOGIN;
    END IF;
END $$;
GRANT gtts_kullanici TO gtts_app;
GRANT USAGE ON SCHEMA public TO gtts_kullanici;

-- Kullanıcı bağlamında yalnızca okuma (CRM ekranları). Yazma uçları ayrı ele alınır.
GRANT SELECT ON
    employees, offices, org_units, unit_memberships, delegations, holidays, leave_types,
    leave_requests, field_days, calendar_events, agent_events, timer_events, classifications,
    allocations, daily_summaries, time_entries, daily_plans, daily_plan_items, tasks, projects
TO gtts_kullanici;

-- ───────────── İzleyen ve kapsam fonksiyonları ─────────────

CREATE FUNCTION gtts_izleyen() RETURNS uuid
LANGUAGE sql STABLE AS $$
    SELECT nullif(current_setting('gtts.kullanici', true), '')::uuid
$$;

CREATE FUNCTION gtts_ik() RETURNS boolean
LANGUAGE sql STABLE AS $$
    SELECT coalesce(current_setting('gtts.ik', true), '') = 'true'
$$;

-- İzleyen, hedef çalışanın o tarihteki biriminin yönetici zincirinde mi (vekalet dahil).
-- SECURITY DEFINER: hiyerarşi tabloları politikadan bağımsız okunur.
CREATE FUNCTION gtts_yonetir(izleyen uuid, hedef uuid, tarih date) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
    WITH RECURSIVE
    yetki AS (
        SELECT izleyen AS id
        UNION
        SELECT veren_id FROM delegations WHERE vekil_id = izleyen AND baslangic <= now() AND bitis > now()
    ),
    yonetilen AS (
        SELECT u.id FROM org_units u WHERE u.yonetici_id IN (SELECT id FROM yetki)
        UNION
        SELECT c.id FROM org_units c JOIN yonetilen y ON c.ust_birim_id = y.id
    )
    SELECT izleyen IS NOT NULL AND EXISTS (
        SELECT 1 FROM unit_memberships m
        WHERE m.employee_id = hedef AND m.unit_id IN (SELECT id FROM yonetilen)
          AND m.baslangic <= tarih AND (m.bitis IS NULL OR m.bitis > tarih)
    )
$$;

-- Canlı durum ve geliş/çıkış görünürlüğü: kendisi, aynı ekip, yönetici zinciri, ofis müdürü, İK.
CREATE FUNCTION gtts_canli_gorur(izleyen uuid, hedef uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
    SELECT izleyen IS NOT NULL AND (
        izleyen = hedef
        OR gtts_ik()
        OR gtts_yonetir(izleyen, hedef, current_date)
        OR EXISTS (
            SELECT 1 FROM unit_memberships a JOIN unit_memberships b ON a.unit_id = b.unit_id
            WHERE a.employee_id = izleyen AND b.employee_id = hedef
              AND a.baslangic <= current_date AND (a.bitis IS NULL OR a.bitis > current_date)
              AND b.baslangic <= current_date AND (b.bitis IS NULL OR b.bitis > current_date)
        )
        OR EXISTS (
            SELECT 1 FROM employees e JOIN offices o ON o.id = e.office_id
            WHERE e.id = hedef AND o.mudur_id = izleyen
        )
    )
$$;

GRANT EXECUTE ON FUNCTION gtts_izleyen(), gtts_ik(), gtts_yonetir(uuid, uuid, date), gtts_canli_gorur(uuid, uuid)
TO gtts_app, gtts_kullanici;

-- ───────────── Politikalar ─────────────
-- Süre ve ayrıntı verisi: kendisi ve yönetici zinciri. Ekip arkadaşı süre göremez.

DO $$
DECLARE
    t record;
BEGIN
    FOR t IN SELECT * FROM (VALUES
        ('time_entries', 'is_gunu'),
        ('classifications', 'lower(aralik)::date'),
        ('allocations', 'is_gunu'),
        ('timer_events', 'cihaz_zamani::date'),
        ('daily_plans', 'is_gunu')
    ) AS v (tablo, tarih)
    LOOP
        EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t.tablo);
        EXECUTE format('CREATE POLICY sistem ON %I TO gtts_app USING (true) WITH CHECK (true)', t.tablo);
        EXECUTE format(
            'CREATE POLICY kullanici ON %I FOR SELECT TO gtts_kullanici USING (employee_id = gtts_izleyen() OR gtts_yonetir(gtts_izleyen(), employee_id, %s))',
            t.tablo, t.tarih);
    END LOOP;
END $$;

-- Günlük özet: İK da görür (mesai saatleri, fazla çalışma, yasal sınırlar).
ALTER TABLE daily_summaries ENABLE ROW LEVEL SECURITY;
CREATE POLICY sistem ON daily_summaries TO gtts_app USING (true) WITH CHECK (true);
CREATE POLICY kullanici ON daily_summaries FOR SELECT TO gtts_kullanici
    USING (employee_id = gtts_izleyen() OR gtts_ik() OR gtts_yonetir(gtts_izleyen(), employee_id, is_gunu));

-- Ham olaylar, toplantılar, izin ve saha: canlı durum görünürlüğü.
DO $$
DECLARE
    tablo text;
BEGIN
    FOREACH tablo IN ARRAY ARRAY['agent_events', 'calendar_events', 'leave_requests', 'field_days'] LOOP
        EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', tablo);
        EXECUTE format('CREATE POLICY sistem ON %I TO gtts_app USING (true) WITH CHECK (true)', tablo);
        EXECUTE format(
            'CREATE POLICY kullanici ON %I FOR SELECT TO gtts_kullanici USING (gtts_canli_gorur(gtts_izleyen(), employee_id))',
            tablo);
    END LOOP;
END $$;

-- ───────────── Aylık bölüm işi ─────────────
-- Bölüm oluşturma tablo sahibi yetkisi ister. Fonksiyon sahibin yetkisiyle çalışır (SECURITY DEFINER)
-- ve yalnızca agent_events bölümü açabilir; uygulama günlük işte gelecek ayları güvenle oluşturur.
-- Varsayılan bölümde o aya ait satır varsa bölüm açılamaz; bu yüzden aylar önceden açılır.
ALTER FUNCTION gtts_ensure_month_partition(date) SECURITY DEFINER SET search_path = public;
REVOKE ALL ON FUNCTION gtts_ensure_month_partition(date) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gtts_ensure_month_partition(date) TO gtts_app;
