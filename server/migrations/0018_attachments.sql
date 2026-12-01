-- Dosya ve fotoğraf ekleri · şartname v2 → Dosya ve fotoğraf ekleri (kanıt); Nereye eklenebilir, kim görür.
-- Dosya içeriği nesne deposundadır (S3 uyumlu, nesne kilidi yönetişim modunda); tabloda özet ve üst veri.

ALTER TABLE attachments ADD COLUMN geri_cekme_zamani timestamptz;
GRANT UPDATE (geri_cekme_zamani) ON attachments TO gtts_app;
CREATE INDEX attachments_kayit ON attachments (kayit_turu, kayit_id);

-- Bir eki, bağlı olduğu kaydı görebilen görür; yükleyen ve kaydın sahibi her zaman görür.
-- Görev ve akşam raporu: ekip arkadaşları ve yönetici zinciri. Saha ve düzeltme: yönetici zinciri.
-- İzin: yönetici zinciri ve İK. Rapor (sağlık): yalnızca çalışan ve İK.
GRANT SELECT ON attachments TO gtts_kullanici;
ALTER TABLE attachments ENABLE ROW LEVEL SECURITY;
CREATE POLICY sistem ON attachments TO gtts_app USING (true) WITH CHECK (true);
CREATE POLICY kullanici ON attachments FOR SELECT TO gtts_kullanici USING (
    durum <> 'IMHA' AND (
        yukleyen = gtts_izleyen() OR employee_id = gtts_izleyen()
        OR (kayit_turu IN ('GOREV', 'GUNLUK_RAPOR')
            AND (gtts_ekip_arkadasi(gtts_izleyen(), employee_id, yukleme_zamani::date)
                 OR gtts_yonetir(gtts_izleyen(), employee_id, yukleme_zamani::date)))
        OR (kayit_turu IN ('SAHA', 'DUZELTME') AND gtts_yonetir(gtts_izleyen(), employee_id, yukleme_zamani::date))
        OR (kayit_turu = 'IZIN' AND (gtts_ik() OR gtts_yonetir(gtts_izleyen(), employee_id, yukleme_zamani::date)))
        OR (kayit_turu = 'RAPOR' AND gtts_ik())
    ));
