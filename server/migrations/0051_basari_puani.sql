-- SynergyHub 5. aşama: Birleşik Başarı Puanı (BP), Günün Yıldızı, Haftanın En İyisi (MVP) ve aylık kademe
-- (src/achievements.ts, src/routes/achievements.ts).
--
-- BP kalemleri günlük işte (jobs/daily-compute.ts) gün kesinleşince deftere yazılır ve bir daha değişmez:
--   MESAI    tam zamanlının kapanmış günündeki net çalışma (daily_summaries): +2 BP/saat (her yarım saat 1 BP)
--   BEYAN    serbest uzmanın onaylanan iş beyanındaki süre, onay gününe: +2 BP/saat
--   KART     tamamlanan story point'li görev kartı, tamamlanma gününe, atanana: +10 BP/SP (kart bir kez sayılır)
--   KUPA     alınan (gizlenmemiş) kupa: +3 BP
--   BILGELIK Soru Sor'da kabul edilen yanıtın Bilgelik Kupası: +40 BP (ayrıca kupa olarak sayılmaz)
-- Gün, kişinin saat dilimindeki tarihtir. Bir gün herkes için kapanıp günlük özet kuyruğu boşalınca kesinleşir.
--
-- Günün Yıldızı o günün katkı puanında (saat kalemleri hariç BP: tam zamanlının saati her gün, serbest uzmanınki
-- haftalık onayda toplu gelir) birincidir; eşitlikte toplam BP, o da eşitse eşit olanların hepsi. Haftanın En
-- İyisi pazartesi–pazar, aylık kademe takvim ayı toplam BP'siyle belirlenir. Ödüller USD'dir ve hakedişe girer:
-- tam zamanlıya bordroda performans primi, serbest uzmana faturasında başarıya bağlı ek hizmet bedeli (success
-- fee). Ücretli izin ve eğitim bütçesi yalnızca tam zamanlıya verilir (serbest uzmanda bağımlılık ilişkisi
-- izlenimi doğurur); izin günü yıllık izin bakiyesine düzeltme olarak eklenir.

CREATE TABLE achievement_entries (
    id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    employee_id uuid NOT NULL REFERENCES employees(id),
    gun         date NOT NULL,
    tur         text NOT NULL CHECK (tur IN ('MESAI', 'BEYAN', 'KART', 'KUPA', 'BILGELIK')),
    -- MESAI ve BEYAN'da dakika, KART'ta story point, KUPA ve BILGELIK'te 1.
    miktar      integer NOT NULL CHECK (miktar > 0),
    bp          integer NOT NULL CHECK (bp > 0),
    -- Kaynak: beyan, görev kartı ya da kupa. MESAI'de boş (kişi ve gün yeter).
    kaynak_id   uuid,
    zaman       timestamptz NOT NULL DEFAULT now(),
    CHECK ((tur = 'MESAI') = (kaynak_id IS NULL))
);
CREATE UNIQUE INDEX achievement_entries_kaynak ON achievement_entries (tur, kaynak_id) WHERE kaynak_id IS NOT NULL;
CREATE UNIQUE INDEX achievement_entries_mesai ON achievement_entries (employee_id, gun) WHERE tur = 'MESAI';
CREATE INDEX achievement_entries_kisi ON achievement_entries (employee_id, gun);
CREATE INDEX achievement_entries_gun ON achievement_entries (gun);

-- Kesinleşen gün, hafta (pazartesi) ve ay (ayın 1'i). Kazanan olmasa da dönem bir kez kesinleşir.
CREATE TABLE achievement_periods (
    tur        text NOT NULL CHECK (tur IN ('GUN', 'HAFTA', 'AY')),
    donem      date NOT NULL,
    kesinlesme timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tur, donem),
    CHECK (tur <> 'HAFTA' OR extract(isodow FROM donem) = 1),
    CHECK (tur <> 'AY' OR extract(day FROM donem) = 1)
);

CREATE TABLE achievement_awards (
    id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tur            text NOT NULL CHECK (tur IN ('GUNUN_YILDIZI', 'HAFTANIN_MVP', 'AYLIK_KADEME')),
    -- Gün, hafta (pazartesi) ya da ay (ayın 1'i).
    donem          date NOT NULL,
    employee_id    uuid NOT NULL REFERENCES employees(id),
    bp             integer NOT NULL CHECK (bp > 0),
    -- Günün Yıldızında katkı puanı (saat kalemleri hariç BP).
    katki          integer CHECK (katki > 0),
    kademe         text CHECK (kademe IN ('BRONZ', 'GUMUS', 'ALTIN', 'SUPERNOVA')),
    tutar          numeric(10, 2) NOT NULL CHECK (tutar > 0),
    para_birimi    text NOT NULL DEFAULT 'USD' CHECK (para_birimi = 'USD'),
    -- Kazanıldığı andaki çalışma türü: ödemenin bordro primi mi, fatura kalemi mi olacağını belirler.
    calisma_turu   text NOT NULL CHECK (calisma_turu IN ('TAM_ZAMANLI', 'SERBEST')),
    izin_gun       smallint NOT NULL DEFAULT 0 CHECK (izin_gun BETWEEN 0 AND 2),
    egitim_butcesi boolean NOT NULL DEFAULT false,
    zaman          timestamptz NOT NULL DEFAULT now(),
    UNIQUE (tur, donem, employee_id),
    CHECK ((tur = 'AYLIK_KADEME') = (kademe IS NOT NULL)),
    CHECK ((tur = 'GUNUN_YILDIZI') = (katki IS NOT NULL)),
    CHECK (tur <> 'HAFTANIN_MVP' OR extract(isodow FROM donem) = 1),
    CHECK (tur <> 'AYLIK_KADEME' OR extract(day FROM donem) = 1),
    CHECK (calisma_turu = 'TAM_ZAMANLI' OR (izin_gun = 0 AND NOT egitim_butcesi))
);
CREATE INDEX achievement_awards_kisi ON achievement_awards (employee_id, donem);
CREATE INDEX achievement_awards_donem ON achievement_awards (donem);

GRANT SELECT, INSERT ON achievement_entries, achievement_periods, achievement_awards TO gtts_app;
ALTER TABLE achievement_entries ENABLE ROW LEVEL SECURITY;
ALTER TABLE achievement_periods ENABLE ROW LEVEL SECURITY;
ALTER TABLE achievement_awards ENABLE ROW LEVEL SECURITY;
CREATE POLICY sistem ON achievement_entries TO gtts_app USING (true) WITH CHECK (true);
CREATE POLICY sistem ON achievement_periods TO gtts_app USING (true) WITH CHECK (true);
CREATE POLICY sistem ON achievement_awards TO gtts_app USING (true) WITH CHECK (true);
-- CRM ekranı: BP kalemlerini kişi kendisi görür. Günün Yıldızı ve Haftanın En İyisi şirket içinde herkese
-- açıktır; aylık kademe kişiye, İK'ya ve muhasebeye (uygulama denetler).
GRANT SELECT ON achievement_entries, achievement_periods, achievement_awards TO gtts_kullanici;
CREATE POLICY kullanici ON achievement_entries FOR SELECT TO gtts_kullanici USING (employee_id = gtts_izleyen());
CREATE POLICY kullanici ON achievement_periods FOR SELECT TO gtts_kullanici USING (true);
CREATE POLICY kullanici ON achievement_awards FOR SELECT TO gtts_kullanici
    USING (tur <> 'AYLIK_KADEME' OR employee_id = gtts_izleyen() OR gtts_ik());

-- Kişi bazında imha (src/destruction/person.ts): BP kalemleri ve ödülleri silinir.
CREATE POLICY imha ON achievement_entries TO gtts_imha USING (true) WITH CHECK (true);
CREATE POLICY imha ON achievement_awards TO gtts_imha USING (true) WITH CHECK (true);
CREATE POLICY imha ON achievement_periods TO gtts_imha USING (true) WITH CHECK (true);
GRANT SELECT, DELETE ON achievement_entries, achievement_awards TO gtts_imha;

-- Günün Yıldızı, Haftanın En İyisi ve aylık kademe kazanana bildirilir.
ALTER TABLE notifications DROP CONSTRAINT notifications_tur_check;
ALTER TABLE notifications ADD CONSTRAINT notifications_tur_check
    CHECK (tur IN ('ISTISNA', 'TATIL_TAKVIMI', 'TOPLANTI', 'GOREV', 'SORUN_BILDIRIMI', 'PUANTAJ', 'TAKDIR', 'SORU', 'BEYAN', 'BASARI'));
