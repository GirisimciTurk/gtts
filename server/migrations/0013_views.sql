-- Kolon düzeyinde görünürlük · şartname v2 → Organizasyon hiyerarşisi → Kim neyi görür; Teknik uygulama
-- ("ekip arkadaşı için süre kolonlarını içermeyen ayrı görünümler (view) kullanılır").
--
-- Tablolar en dar kapsamla açılır (kendisi, yönetici zinciri; gerekiyorsa İK). Daha geniş kitle
-- (ekip arkadaşı, ofis müdürü, İK) yalnızca aşağıdaki görünümlerden ve yalnızca izinli kolonlarla okur.
-- Görünümler tablo sahibinin yetkisiyle çalışır (RLS'yi aşar), bu yüzden süzgeç her görünümde
-- açıkça yazılır; security_barrier sızdıran fonksiyonların süzgeçten önce çalışmasını önler.

-- İzleyen ve hedef o tarihte aynı birimin üyesi mi.
CREATE FUNCTION gtts_ekip_arkadasi(izleyen uuid, hedef uuid, tarih date) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
    SELECT izleyen IS NOT NULL AND EXISTS (
        SELECT 1 FROM unit_memberships a JOIN unit_memberships b ON a.unit_id = b.unit_id
        WHERE a.employee_id = izleyen AND b.employee_id = hedef
          AND a.baslangic <= tarih AND (a.bitis IS NULL OR a.bitis > tarih)
          AND b.baslangic <= tarih AND (b.bitis IS NULL OR b.bitis > tarih)
    )
$$;
GRANT EXECUTE ON FUNCTION gtts_ekip_arkadasi(uuid, uuid, date) TO gtts_app, gtts_kullanici;

-- ───────────── Günlük özet: İK yalnızca mesai kolonları ─────────────
-- Tablo: kendisi ve yönetici zinciri (mola, toplantı, aktif süre dahil). İK artık tablodan okumaz.
DROP POLICY kullanici ON daily_summaries;
CREATE POLICY kullanici ON daily_summaries FOR SELECT TO gtts_kullanici
    USING (employee_id = gtts_izleyen() OR gtts_yonetir(gtts_izleyen(), employee_id, is_gunu));

CREATE VIEW mesai_ozetleri WITH (security_barrier) AS
SELECT employee_id, is_gunu, gelis, cikis, tahmini_cikis, ofis, gun_durumu,
       mesai_sn, net_calisma_sn, beklenen_sn, tatil_calismasi_sn, gunluk_sinir_asildi
FROM daily_summaries
WHERE gtts_izleyen() IS NOT NULL
  AND (employee_id = gtts_izleyen() OR gtts_ik() OR gtts_yonetir(gtts_izleyen(), employee_id, is_gunu));

-- ───────────── Görevler ve plan kartları: ekip arkadaşı süresiz ─────────────
-- Görevler (başlık, durum, atayan): atanan, açan, ekip arkadaşları, yönetici zinciri.
ALTER TABLE tasks ENABLE ROW LEVEL SECURITY;
CREATE POLICY sistem ON tasks TO gtts_app USING (true) WITH CHECK (true);
CREATE POLICY kullanici ON tasks FOR SELECT TO gtts_kullanici USING (
    atanan_id = gtts_izleyen() OR olusturan_id = gtts_izleyen()
    OR gtts_ekip_arkadasi(gtts_izleyen(), atanan_id, current_date)
    OR gtts_yonetir(gtts_izleyen(), atanan_id, current_date));

-- Plan kalemleri planın görünürlüğünü izler (önceden kısıtsızdı).
ALTER TABLE daily_plan_items ENABLE ROW LEVEL SECURITY;
CREATE POLICY sistem ON daily_plan_items TO gtts_app USING (true) WITH CHECK (true);
CREATE POLICY kullanici ON daily_plan_items FOR SELECT TO gtts_kullanici
    USING (EXISTS (SELECT 1 FROM daily_plans p WHERE p.id = plan_id));

-- Ekip kartları: sabah planı ve akşam raporu, süreler hariç (zaman damgası, dağıtım, süre yok).
CREATE VIEW plan_kartlari WITH (security_barrier) AS
SELECT p.employee_id, p.is_gunu, p.plan_notu, p.yarin_notu,
       p.plan_zamani IS NOT NULL AS plan_girildi, p.rapor_zamani IS NOT NULL AS rapor_girildi,
       i.task_id, t.baslik AS gorev_basligi, t.durum AS gorev_durumu, t.olusturan_id AS gorev_atayan,
       i.planli, i.durum, i.bloke_nedeni
FROM daily_plans p
LEFT JOIN daily_plan_items i ON i.plan_id = p.id
LEFT JOIN tasks t ON t.id = i.task_id
WHERE gtts_izleyen() IS NOT NULL AND (
    p.employee_id = gtts_izleyen()
    OR gtts_ekip_arkadasi(gtts_izleyen(), p.employee_id, p.is_gunu)
    OR gtts_yonetir(gtts_izleyen(), p.employee_id, p.is_gunu));

-- ───────────── İzin: tür yalnızca hak eden görür ─────────────
-- Tablo: kendisi ve İK (türüyle). Yönetici zinciri türü görür ama raporlu gün (özel nitelikli)
-- yalnızca "izinli"; ekip arkadaşı ve ofis müdürü yalnızca etkin izni, türsüz görür.
DROP POLICY kullanici ON leave_requests;
CREATE POLICY kullanici ON leave_requests FOR SELECT TO gtts_kullanici
    USING (employee_id = gtts_izleyen() OR gtts_ik());

CREATE VIEW izin_gorunumu WITH (security_barrier) AS
WITH k AS (
    SELECT r.*, t.ad AS tur_adi, t.ozel_nitelikli,
           (r.employee_id = gtts_izleyen() OR gtts_ik()) AS tam,
           gtts_yonetir(gtts_izleyen(), r.employee_id, r.baslangic::date) AS yonetici,
           (r.durum = 'ONAYLANDI' OR (r.durum = 'BEKLIYOR' AND t.ozel_nitelikli)) AS etkin
    FROM leave_requests r JOIN leave_types t ON t.id = r.leave_type_id
    WHERE gtts_izleyen() IS NOT NULL
)
SELECT id, employee_id, baslangic, bitis, etkin,
       CASE WHEN tam OR yonetici THEN durum END AS durum,
       CASE WHEN tam OR (yonetici AND NOT ozel_nitelikli) THEN tur_adi END AS tur
FROM k
WHERE tam OR yonetici OR (etkin AND gtts_canli_gorur(gtts_izleyen(), employee_id));

-- ───────────── Saha: ekip arkadaşı ve ofis müdürü yalnızca "sahada" ─────────────
-- Tablo: kendisi, yönetici zinciri (notuyla) ve İK.
DROP POLICY kullanici ON field_days;
CREATE POLICY kullanici ON field_days FOR SELECT TO gtts_kullanici
    USING (employee_id = gtts_izleyen() OR gtts_ik() OR gtts_yonetir(gtts_izleyen(), employee_id, lower(planlanan)::date));

CREATE VIEW saha_gorunumu WITH (security_barrier) AS
WITH k AS (
    SELECT f.*, (f.employee_id = gtts_izleyen() OR gtts_ik()
                 OR gtts_yonetir(gtts_izleyen(), f.employee_id, lower(f.planlanan)::date)) AS tam
    FROM field_days f
    WHERE gtts_izleyen() IS NOT NULL
)
SELECT id, employee_id, coalesce(gerceklesen, planlanan) AS aralik,
       CASE WHEN tam THEN durum END AS durum,
       CASE WHEN tam THEN crm_musteri_id END AS crm_musteri_id,
       CASE WHEN tam THEN not_metni END AS not_metni
FROM k
WHERE tam OR (durum = 'ONAYLANDI' AND gtts_canli_gorur(gtts_izleyen(), employee_id));

GRANT SELECT ON mesai_ozetleri, plan_kartlari, izin_gorunumu, saha_gorunumu TO gtts_kullanici;
