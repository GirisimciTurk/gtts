-- Canlı durum görünürlüğü · 2026-12-04: ham olaylar ve toplantılar için satır düzeyi güvenlik hızlandırıldı.
--
-- 0009_rls.sql'deki politika her satırda gtts_canli_gorur(izleyen, employee_id) çağırıyordu. Fonksiyon
-- SECURITY DEFINER olduğu için sorguya açılamaz; 300 kişilik canlı durumda (~57 bin olay satırı) aynı 300
-- kişi için 57 bin kez çalışıyor ve sorgu 300 ms sürüyordu. Sonuç yalnızca kişiye bağlıdır: izleyenin
-- görebildiği kişiler sorgu başına bir kez hesaplanır, satırlar bu kümede aranır (hashed SubPlan), ~20 ms.
--
-- Anlam aynıdır: görünen kişi kümesi gtts_canli_gorur'un doğru döndüğü çalışanlardır. Tek fark, çalışan
-- tablosunda olmayan bir employee_id'li satırın artık kimseye görünmemesidir (eskiden İK'ya görünürdü;
-- böyle satır olmamalı, kişi imhası olayları da siler).

CREATE FUNCTION gtts_canli_gorunenler() RETURNS SETOF uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
    SELECT e.id FROM employees e WHERE gtts_canli_gorur(gtts_izleyen(), e.id)
$$;
REVOKE ALL ON FUNCTION gtts_canli_gorunenler() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gtts_canli_gorunenler() TO gtts_app, gtts_kullanici;

DROP POLICY kullanici ON agent_events;
CREATE POLICY kullanici ON agent_events FOR SELECT TO gtts_kullanici
    USING (employee_id IN (SELECT gtts_canli_gorunenler()));

DROP POLICY kullanici ON calendar_events;
CREATE POLICY kullanici ON calendar_events FOR SELECT TO gtts_kullanici
    USING (employee_id IN (SELECT gtts_canli_gorunenler()));
