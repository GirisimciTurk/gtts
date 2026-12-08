-- SynergyHub modülü, 1. aşama · 2026-12-08 kararı: SynergyHub (10 tam zamanlı Pod Lideri, ~100 serbest uzman;
-- Boston, Berlin, İstanbul, Ankara) ayrı bir uygulama değil, aynı şirketin GTTS'ine eklenir.
--
-- Çalışma türü: TAM_ZAMANLI (bugünkü herkes) ya da SERBEST (serbest uzman, freelancer). Serbest uzman
-- masaüstü ajanını kaydedemez; mesaisi, mola hakkı, vardiyası, izin hak edişi, günlük hesabı, istisnası ve
-- puantajı yoktur. Gerekçe: hukuk/vergi risk analizi — saat zorunluluğu ve izleme serbest çalışanı
-- "gizli işçi" (TR: SGK, DE: Scheinselbstständigkeit, ABD: IRS/DOL) yapar; gizli izleme GDPR'a aykırıdır.
--
-- Şehir: kişinin çalıştığı şehir (Boston, Berlin, İstanbul, Ankara…); saat dilimi ayrı alanda kalır.

ALTER TABLE employees
    ADD COLUMN calisma_turu text NOT NULL DEFAULT 'TAM_ZAMANLI' CHECK (calisma_turu IN ('TAM_ZAMANLI', 'SERBEST')),
    ADD COLUMN sehir text CHECK (char_length(sehir) BETWEEN 1 AND 60);

ALTER TABLE employees ADD CONSTRAINT employees_serbest_mesaisiz
    CHECK (calisma_turu = 'TAM_ZAMANLI' OR (mesai_baslangic IS NULL AND mesai_bitis IS NULL AND gunluk_mola_dk IS NULL));

-- Şehir kişisel veridir: kişi imhasında silinir (src/destruction/person.ts).
GRANT UPDATE (sehir) ON employees TO gtts_imha;
