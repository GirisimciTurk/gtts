-- Değişmezlik ve imha kuralları · şartname v2 → Veri modeli → Değişmezlik ve imha kuralları
-- Grup rolleri NOLOGIN'dir. Uygulamanın ve imha işinin giriş kullanıcıları dağıtımda
-- (deploy/postgres-init) oluşturulur ve bu rollere üye yapılır.

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'gtts_app') THEN
        CREATE ROLE gtts_app NOLOGIN;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'gtts_imha') THEN
        CREATE ROLE gtts_imha NOLOGIN;
    END IF;
END $$;

GRANT USAGE ON SCHEMA public TO gtts_app, gtts_imha;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO gtts_app;

-- Ham olaylar ve çalışan girdileri: yalnızca ekleme ve okuma.
GRANT SELECT, INSERT ON
    agent_events, agent_event_ids, access_log,
    timer_events, classifications, allocations, leave_balances
TO gtts_app;

-- Toplantılar: EKYP değişiklikleri aynı kaydı günceller (harici_id ile).
GRANT SELECT, INSERT, UPDATE ON calendar_events TO gtts_app;

-- Talep tabloları: ekleme + yalnızca karar kolonlarında güncelleme.
GRANT SELECT, INSERT ON leave_requests, field_days, corrections TO gtts_app;
GRANT UPDATE (durum, onaylayan, karar_zamani, dusulen_gun) ON leave_requests TO gtts_app;
GRANT UPDATE (durum, onaylayan, karar_zamani, gerceklesen) ON field_days TO gtts_app;
GRANT UPDATE (durum, onaylayan, karar_zamani) ON corrections TO gtts_app;

-- Ekler: dosya değişmez; yalnızca durum (geri çekme, karantina) ve kilit tarihi güncellenir.
GRANT SELECT, INSERT ON attachments TO gtts_app;
GRANT UPDATE (durum, kilit_bitis, zaman_damgasi) ON attachments TO gtts_app;

-- Ana kayıtlar, ayarlar, plan ve türetilmiş tablolar: uygulama yönetir (silme yok).
GRANT SELECT, INSERT, UPDATE ON
    offices, employees, org_units, unit_memberships, delegations, devices,
    projects, tasks, holidays, leave_types,
    daily_plans, daily_plan_items, api_clients, report_subscriptions
TO gtts_app;

-- Türetilmiş tablolar: bir gün yeniden hesaplanınca o günün satırları yeniden yazılır.
GRANT SELECT, INSERT, UPDATE, DELETE ON time_entries, daily_summaries TO gtts_app;

-- İmha rolü: saklama süresi dolan çalışanların satırlarını siler (tutanak üretilerek).
GRANT SELECT, DELETE ON ALL TABLES IN SCHEMA public TO gtts_imha;
