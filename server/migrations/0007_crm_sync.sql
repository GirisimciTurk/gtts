-- CRM senkronizasyonu · şartname v2 → CRM'e eklenecekler → Değişiklik webhook'u (/sync/employees)

-- Birimler CRM'de tutulur; Zaman Servisi kendi kimliğini üretir, CRM kimliğiyle eşler.
ALTER TABLE org_units ADD COLUMN crm_birim_id text UNIQUE;

-- Ofisler Zaman Servisinde yönetilir (ağ parmak izi, öğle arası); personel kartındaki ofis
-- bu kısa kodla eşlenir (ör. IST, ANK, IZM, YURTDISI).
ALTER TABLE offices ADD COLUMN kod text UNIQUE;
