-- SynergyHub 7. aşama: Kahve Ruleti (Random Coffee Roulette) ve Haftalık Global Demo Day.
--
-- Kahve Ruleti gönüllüdür (serbest uzmana zorunluluk yüklenmez): katılan kişiler her hafta (İstanbul takvimi,
-- pazartesi) farklı şehirlerden rastgele ikililere (tek sayıda bir üçlü) eşleşir; son haftaların eşleri
-- mümkünse tekrar etmez. Grubun herkesi "görüştük" deyince her birine +10 Sinerji Kupası verilir.
--
-- Demo Day her cuma 17:00 (İstanbul) 15 dakikalık oturumdur. Hafta içinde herkes bir işi aday gösterir; İK en
-- fazla üçünü sahneye alır. Oturum başlayınca sahne kilitlenir, oylama açılır ve hafta sonunda (pazar bitince)
-- kapanır: herkes bir oy verir, kendi işine veremez. Geçen haftanın en iyisi (Haftanın En İyisi) bu Demo Day'de
-- teşekkür notu yazabilir.

CREATE TABLE coffee_optins (
    employee_id uuid PRIMARY KEY REFERENCES employees(id),
    zaman       timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE coffee_rounds (
    hafta     date PRIMARY KEY CHECK (extract(isodow FROM hafta) = 1),
    katilimci integer NOT NULL CHECK (katilimci >= 0),
    zaman     timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE coffee_matches (
    id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    hafta       date NOT NULL REFERENCES coffee_rounds(hafta),
    -- Grubun herkesi görüştük dediği an (Sinerji Kupası verildi).
    tamamlanma  timestamptz
);
CREATE INDEX coffee_matches_hafta ON coffee_matches (hafta);

CREATE TABLE coffee_members (
    match_id    uuid NOT NULL REFERENCES coffee_matches(id),
    hafta       date NOT NULL,
    employee_id uuid NOT NULL REFERENCES employees(id),
    gorustuk    timestamptz,
    PRIMARY KEY (match_id, employee_id),
    UNIQUE (hafta, employee_id)
);
CREATE INDEX coffee_members_calisan ON coffee_members (employee_id);

CREATE TABLE demo_days (
    hafta          date PRIMARY KEY CHECK (extract(isodow FROM hafta) = 1),
    canli_baglanti text CHECK (canli_baglanti ~ '^https://' AND length(canli_baglanti) <= 500),
    kayit_baglanti text CHECK (kayit_baglanti ~ '^https://' AND length(kayit_baglanti) <= 500),
    guncelleyen    uuid NOT NULL REFERENCES employees(id),
    guncelleme     timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE demo_entries (
    id        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    hafta     date NOT NULL CHECK (extract(isodow FROM hafta) = 1),
    -- İşin sahibi (sunacak kişi) ve aday gösteren (kişi imhasında boşalır).
    sahip_id  uuid NOT NULL REFERENCES employees(id),
    oneren_id uuid REFERENCES employees(id),
    baslik    text NOT NULL CHECK (length(baslik) BETWEEN 3 AND 120),
    aciklama  text NOT NULL DEFAULT '' CHECK (length(aciklama) <= 1000),
    baglanti  text CHECK (baglanti ~ '^https://' AND length(baglanti) <= 500),
    -- Sahne sırası (1–3); null ise aday.
    sira      smallint CHECK (sira BETWEEN 1 AND 3),
    zaman     timestamptz NOT NULL DEFAULT now(),
    UNIQUE (id, hafta)
);
CREATE UNIQUE INDEX demo_entries_sira ON demo_entries (hafta, sira) WHERE sira IS NOT NULL;
CREATE INDEX demo_entries_hafta ON demo_entries (hafta);
CREATE INDEX demo_entries_sahip ON demo_entries (sahip_id);

CREATE TABLE demo_votes (
    hafta       date NOT NULL,
    employee_id uuid NOT NULL REFERENCES employees(id),
    entry_id    uuid NOT NULL,
    zaman       timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (hafta, employee_id),
    FOREIGN KEY (entry_id, hafta) REFERENCES demo_entries(id, hafta)
);
CREATE INDEX demo_votes_aday ON demo_votes (entry_id);

CREATE TABLE demo_thanks (
    hafta       date NOT NULL CHECK (extract(isodow FROM hafta) = 1),
    employee_id uuid NOT NULL REFERENCES employees(id),
    metin       text NOT NULL CHECK (length(metin) BETWEEN 3 AND 500),
    zaman       timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (hafta, employee_id)
);

GRANT SELECT, INSERT, DELETE ON coffee_optins TO gtts_app;
GRANT SELECT, INSERT ON coffee_rounds, coffee_matches, coffee_members, demo_days, demo_entries, demo_votes, demo_thanks TO gtts_app;
GRANT UPDATE (tamamlanma) ON coffee_matches TO gtts_app;
GRANT UPDATE (gorustuk) ON coffee_members TO gtts_app;
GRANT UPDATE (canli_baglanti, kayit_baglanti, guncelleyen, guncelleme) ON demo_days TO gtts_app;
GRANT UPDATE (sira), DELETE ON demo_entries TO gtts_app;
GRANT UPDATE (entry_id, zaman) ON demo_votes TO gtts_app;
GRANT UPDATE (metin, zaman) ON demo_thanks TO gtts_app;
ALTER TABLE coffee_optins ENABLE ROW LEVEL SECURITY;
ALTER TABLE coffee_rounds ENABLE ROW LEVEL SECURITY;
ALTER TABLE coffee_matches ENABLE ROW LEVEL SECURITY;
ALTER TABLE coffee_members ENABLE ROW LEVEL SECURITY;
ALTER TABLE demo_days ENABLE ROW LEVEL SECURITY;
ALTER TABLE demo_entries ENABLE ROW LEVEL SECURITY;
ALTER TABLE demo_votes ENABLE ROW LEVEL SECURITY;
ALTER TABLE demo_thanks ENABLE ROW LEVEL SECURITY;
CREATE POLICY sistem ON coffee_optins TO gtts_app USING (true) WITH CHECK (true);
CREATE POLICY sistem ON coffee_rounds TO gtts_app USING (true) WITH CHECK (true);
CREATE POLICY sistem ON coffee_matches TO gtts_app USING (true) WITH CHECK (true);
CREATE POLICY sistem ON coffee_members TO gtts_app USING (true) WITH CHECK (true);
CREATE POLICY sistem ON demo_days TO gtts_app USING (true) WITH CHECK (true);
CREATE POLICY sistem ON demo_entries TO gtts_app USING (true) WITH CHECK (true);
CREATE POLICY sistem ON demo_votes TO gtts_app USING (true) WITH CHECK (true);
CREATE POLICY sistem ON demo_thanks TO gtts_app USING (true) WITH CHECK (true);
-- CRM ekranı: kişi kendi katılımını ve eşleşmesini görür; Demo Day herkese açıktır, kimin kime oy verdiği
-- yalnızca oy verene görünür.
GRANT SELECT ON coffee_optins, coffee_rounds, coffee_matches, coffee_members, demo_days, demo_entries, demo_votes, demo_thanks TO gtts_kullanici;
CREATE POLICY kullanici ON coffee_optins FOR SELECT TO gtts_kullanici USING (employee_id = gtts_izleyen() OR gtts_ik());
CREATE POLICY kullanici ON coffee_rounds FOR SELECT TO gtts_kullanici USING (true);
CREATE POLICY kullanici ON coffee_matches FOR SELECT TO gtts_kullanici USING (true);
CREATE POLICY kullanici ON coffee_members FOR SELECT TO gtts_kullanici USING (employee_id = gtts_izleyen() OR gtts_ik());
CREATE POLICY kullanici ON demo_days FOR SELECT TO gtts_kullanici USING (true);
CREATE POLICY kullanici ON demo_entries FOR SELECT TO gtts_kullanici USING (true);
CREATE POLICY kullanici ON demo_votes FOR SELECT TO gtts_kullanici USING (employee_id = gtts_izleyen());
CREATE POLICY kullanici ON demo_thanks FOR SELECT TO gtts_kullanici USING (true);

-- Kişi bazında imha (src/destruction/person.ts): katılımı, eşleşme üyeliği, oyları, işine verilen oylar, işi
-- ve teşekkür notu silinir; aday gösterdiği başkasının işinde gösteren boşalır. Demo Day ayarını güncelleyen
-- şirket kaydında kalır.
CREATE POLICY imha ON coffee_optins TO gtts_imha USING (true) WITH CHECK (true);
CREATE POLICY imha ON coffee_rounds TO gtts_imha USING (true) WITH CHECK (true);
CREATE POLICY imha ON coffee_matches TO gtts_imha USING (true) WITH CHECK (true);
CREATE POLICY imha ON coffee_members TO gtts_imha USING (true) WITH CHECK (true);
CREATE POLICY imha ON demo_days TO gtts_imha USING (true) WITH CHECK (true);
CREATE POLICY imha ON demo_entries TO gtts_imha USING (true) WITH CHECK (true);
CREATE POLICY imha ON demo_votes TO gtts_imha USING (true) WITH CHECK (true);
CREATE POLICY imha ON demo_thanks TO gtts_imha USING (true) WITH CHECK (true);
GRANT SELECT, DELETE ON coffee_optins, coffee_members, demo_entries, demo_votes, demo_thanks TO gtts_imha;
GRANT UPDATE (oneren_id) ON demo_entries TO gtts_imha;

-- Eşleşme kişiye bildirilir (KAHVE); sahneye alınan işin sahibine Demo Day bildirimi gider (DEMO_DAY). Haftanın
-- En İyisine teşekkür hakkı Başarı Puanı bildiriminde söylenir.
ALTER TABLE notifications DROP CONSTRAINT notifications_tur_check;
ALTER TABLE notifications ADD CONSTRAINT notifications_tur_check
    CHECK (tur IN ('ISTISNA', 'TATIL_TAKVIMI', 'TOPLANTI', 'GOREV', 'SORUN_BILDIRIMI', 'PUANTAJ', 'TAKDIR', 'SORU', 'BEYAN', 'BASARI',
                   'HAKEDIS', 'KAHVE', 'DEMO_DAY'));
