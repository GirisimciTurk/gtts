-- GTTS şeması · şartname v2 → Veri modeli
-- Tablolar üç gruptur: ham olaylar (yalnızca INSERT), çalışan girdileri (yalnızca INSERT,
-- talep tablolarında karar kolonları hariç) ve türetilmiş tablolar (hesaplama işi yazar).

CREATE EXTENSION IF NOT EXISTS btree_gist;

-- ───────────── Organizasyon, cihazlar ve ayarlar ─────────────

CREATE TABLE offices (
    id                smallserial PRIMARY KEY,
    ad                text NOT NULL,
    tur               text NOT NULL DEFAULT 'OFIS' CHECK (tur IN ('OFIS','YURT_DISI')),
    ag_gecidi_maclari macaddr[] NOT NULL DEFAULT '{}',      -- yalnızca varsayılan ağ geçidi MAC; BSSID tutulmaz
    ogle_baslangic    time, ogle_bitis time,
    saat_dilimi       text NOT NULL DEFAULT 'Europe/Istanbul'
);

CREATE TABLE employees (                                    -- CRM'den senkronize edilen kopya
    id               uuid PRIMARY KEY,
    crm_personel_id  text UNIQUE NOT NULL,
    mesai_baslangic  time, mesai_bitis time,
    ulke             char(2) NOT NULL DEFAULT 'TR',
    saat_dilimi      text NOT NULL DEFAULT 'Europe/Istanbul', -- Boston: America/New_York
    calisma_gunleri  smallint[] NOT NULL DEFAULT '{1,2,3,4,5}',
    ise_giris        date, dogum_tarihi date,
    ayrilis          date,                                    -- saklama: ayrılıştan sonra 6 yıl
    aktif            boolean NOT NULL DEFAULT true
);

CREATE TABLE org_units (
    id           uuid PRIMARY KEY,
    ad           text NOT NULL,
    tur          text NOT NULL CHECK (tur IN ('SIRKET','DEPARTMAN','EKIP')),
    ust_birim_id uuid REFERENCES org_units(id),
    yonetici_id  uuid REFERENCES employees(id)
);

CREATE TABLE unit_memberships (
    employee_id uuid NOT NULL REFERENCES employees(id),
    unit_id     uuid NOT NULL REFERENCES org_units(id),
    baslangic   date NOT NULL, bitis date,                    -- bitis NULL = halen bu ekipte
    PRIMARY KEY (employee_id, baslangic),
    EXCLUDE USING gist (employee_id WITH =, daterange(baslangic, bitis) WITH &&)  -- tek ekip kuralı
);

CREATE TABLE delegations (
    id        uuid PRIMARY KEY,
    veren_id  uuid NOT NULL REFERENCES employees(id),
    vekil_id  uuid NOT NULL REFERENCES employees(id),
    baslangic timestamptz NOT NULL, bitis timestamptz NOT NULL,
    gerekce   text,
    CHECK (bitis > baslangic)
);

CREATE TABLE devices (
    id                  uuid PRIMARY KEY,
    employee_id         uuid NOT NULL REFERENCES employees(id),
    platform            text NOT NULL CHECK (platform IN ('windows','macos','linux')),
    sahiplik            text NOT NULL CHECK (sahiplik IN ('SIRKET','KISISEL')),
    office_id           smallint REFERENCES offices(id),
    sertifika_parmakizi text NOT NULL,
    kayit_zamani        timestamptz NOT NULL DEFAULT now(),
    aktif               boolean NOT NULL DEFAULT true
);

CREATE TABLE projects (
    id      uuid PRIMARY KEY, ad text NOT NULL,
    unit_id uuid NOT NULL REFERENCES org_units(id),
    aktif   boolean NOT NULL DEFAULT true
);

CREATE TABLE tasks (
    id               uuid PRIMARY KEY,
    atanan_id        uuid NOT NULL REFERENCES employees(id),
    olusturan_id     uuid NOT NULL REFERENCES employees(id),
    baslik           text NOT NULL,
    proje_id         uuid REFERENCES projects(id),
    crm_musteri_id   text,
    is_turu          text CHECK (is_turu IN ('GELISTIRME','DESTEK','SATIS','YONETIM','EGITIM')),
    durum            text NOT NULL DEFAULT 'ACIK' CHECK (durum IN ('ACIK','TAMAMLANDI')),
    olusturma_zamani timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX tasks_atanan_acik ON tasks (atanan_id) WHERE durum = 'ACIK';

-- ───────────── Tatiller, izinler, saha ─────────────

CREATE TABLE holidays (
    id              uuid PRIMARY KEY,
    tarih           date NOT NULL, ad text NOT NULL,
    kapsam          text NOT NULL DEFAULT 'TAM' CHECK (kapsam IN ('TAM','OGLEDEN_SONRA')),
    baslangic_saati time,
    office_id       smallint REFERENCES offices(id),
    tur             text NOT NULL CHECK (tur IN ('RESMI','SIRKET')),
    ulke            char(2) NOT NULL DEFAULT 'TR',
    onaylayan       uuid REFERENCES employees(id)
);
CREATE UNIQUE INDEX holidays_tekil ON holidays (tarih, ulke, coalesce(office_id, 0), ad);

CREATE TABLE leave_types (
    id              smallserial PRIMARY KEY, ad text NOT NULL,
    birim           text NOT NULL CHECK (birim IN ('GUN','YARIM_GUN','SAAT')),
    bakiyeden_duser boolean NOT NULL,
    ozel_nitelikli  boolean NOT NULL DEFAULT false
);

CREATE TABLE leave_requests (
    id            uuid PRIMARY KEY,
    employee_id   uuid NOT NULL REFERENCES employees(id),
    leave_type_id smallint NOT NULL REFERENCES leave_types(id),
    baslangic     timestamptz NOT NULL, bitis timestamptz NOT NULL,
    dusulen_gun   numeric(4,1),
    durum         text NOT NULL CHECK (durum IN ('BEKLIYOR','ONAYLANDI','REDDEDILDI','IPTAL')),
    talep_eden    uuid NOT NULL, onaylayan uuid, not_metni text,
    talep_zamani  timestamptz NOT NULL DEFAULT now(), karar_zamani timestamptz,
    CHECK (bitis > baslangic)
);

CREATE TABLE leave_balances (
    id               bigserial PRIMARY KEY,
    employee_id      uuid NOT NULL REFERENCES employees(id),
    hareket          text NOT NULL CHECK (hareket IN ('HAK_EDIS','KULLANIM','DUZELTME')),
    gun              numeric(4,1) NOT NULL,
    leave_request_id uuid REFERENCES leave_requests(id), gerekce text,
    zaman            timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE field_days (
    id             uuid PRIMARY KEY,
    employee_id    uuid NOT NULL REFERENCES employees(id),
    planlanan      tstzrange NOT NULL,
    gerceklesen    tstzrange,
    crm_musteri_id text, not_metni text,
    durum          text NOT NULL CHECK (durum IN ('BEKLIYOR','ONAYLANDI','REDDEDILDI','IPTAL')),
    onaylayan      uuid, talep_zamani timestamptz NOT NULL DEFAULT now(), karar_zamani timestamptz,
    sonradan       boolean NOT NULL DEFAULT false
);

-- ───────────── Ham olaylar ─────────────

CREATE TABLE agent_events (
    id            bigserial,
    event_uuid    uuid NOT NULL,
    employee_id   uuid NOT NULL, device_id uuid NOT NULL,
    tip           text NOT NULL CHECK (tip IN ('LOGON','LOGOFF','LOCK','UNLOCK','SLEEP','WAKE',
                                               'IDLE_START','IDLE_END','HEARTBEAT','AGENT_STOP')),
    cihaz_zamani  timestamptz NOT NULL,
    sunucu_zamani timestamptz NOT NULL DEFAULT now(),
    office_id     smallint,
    ag_eslesti    boolean,
    saat_sapmasi  boolean NOT NULL DEFAULT false,
    gecikmeli     boolean NOT NULL DEFAULT false,
    PRIMARY KEY (id, sunucu_zamani)
) PARTITION BY RANGE (sunucu_zamani);

CREATE INDEX agent_events_calisan_zaman ON agent_events (employee_id, cihaz_zamani);

-- Bölümlerin dışına düşen olaylar kaybolmasın diye varsayılan bölüm.
CREATE TABLE agent_events_default PARTITION OF agent_events DEFAULT;

-- Ayın bölümünü oluşturur (zamanlanmış iş her ay bir sonraki ayı çağırır).
CREATE FUNCTION gtts_ensure_month_partition(ay date) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
    bas date := date_trunc('month', ay)::date;
    son date := (date_trunc('month', ay) + interval '1 month')::date;
    ad  text := format('agent_events_%s', to_char(bas, 'YYYY_MM'));
BEGIN
    IF to_regclass(ad) IS NULL THEN
        EXECUTE format('CREATE TABLE %I PARTITION OF agent_events FOR VALUES FROM (%L) TO (%L)', ad, bas, son);
    END IF;
END $$;

SELECT gtts_ensure_month_partition((date_trunc('month', now()) + make_interval(months => m))::date)
FROM generate_series(0, 2) AS m;

-- Tekrar gönderimde çift kaydı önleyen tekilleştirme tablosu.
CREATE TABLE agent_event_ids (
    device_id  uuid NOT NULL,
    event_uuid uuid NOT NULL,
    PRIMARY KEY (device_id, event_uuid)
);

CREATE TABLE access_log (
    id             bigserial PRIMARY KEY,
    goruntuleyen   uuid NOT NULL, hedef_employee uuid NOT NULL,
    kapsam         text NOT NULL, gerekce text,
    zaman          timestamptz NOT NULL DEFAULT now()
);

-- ───────────── Çalışan girdileri ─────────────

CREATE TABLE timer_events (
    id            bigserial PRIMARY KEY,
    employee_id   uuid NOT NULL REFERENCES employees(id),
    device_id     uuid, event_uuid uuid NOT NULL UNIQUE,
    task_id       uuid REFERENCES tasks(id),               -- NULL = durduruldu
    cihaz_zamani  timestamptz NOT NULL,
    sunucu_zamani timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE classifications (
    id          bigserial PRIMARY KEY,
    employee_id uuid NOT NULL REFERENCES employees(id),
    aralik      tstzrange NOT NULL,
    kategori    text NOT NULL CHECK (kategori IN ('TOPLANTI','MOLA','DIGER')),
    alt_tur     text CHECK (alt_tur IN ('TELEFON','BILGISAYAR_DISI','DIGER')),
    not_metni   text,
    kaynak      text NOT NULL CHECK (kaynak IN ('MOLA_PENCERESI','AKSAM_RAPORU','OGLE_KURALI')),
    zaman       timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE allocations (
    id          bigserial PRIMARY KEY,
    employee_id uuid NOT NULL REFERENCES employees(id),
    is_gunu     date NOT NULL,
    aralik      tstzrange NOT NULL,
    task_id     uuid NOT NULL REFERENCES tasks(id),
    zaman       timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE calendar_events (
    id               uuid PRIMARY KEY,
    employee_id      uuid NOT NULL REFERENCES employees(id),
    harici_id        text NOT NULL,
    kaynak           text NOT NULL CHECK (kaynak IN ('ajan','ekyp')),
    baslangic        timestamptz NOT NULL, bitis timestamptz NOT NULL,
    katilimci_sayisi int, yanit text, cevrimici boolean,
    proje_id         uuid REFERENCES projects(id),
    crm_musteri_id   text,
    UNIQUE (employee_id, kaynak, harici_id)
);
CREATE INDEX calendar_events_aralik ON calendar_events USING gist (employee_id, tstzrange(baslangic, bitis));

CREATE TABLE corrections (
    id           uuid PRIMARY KEY,
    employee_id  uuid NOT NULL, is_gunu date NOT NULL,
    talep_eden   uuid NOT NULL, onaylayan uuid,
    eski_deger   jsonb NOT NULL, yeni_deger jsonb NOT NULL,
    gerekce      text NOT NULL,
    durum        text NOT NULL CHECK (durum IN ('BEKLIYOR','ONAYLANDI','REDDEDILDI')),
    talep_zamani timestamptz NOT NULL DEFAULT now(), karar_zamani timestamptz
);

-- ───────────── Plan, rapor ve ekler ─────────────

CREATE TABLE daily_plans (
    id           uuid PRIMARY KEY,
    employee_id  uuid NOT NULL, is_gunu date NOT NULL,
    plan_notu    text CHECK (char_length(plan_notu) <= 500), yarin_notu text,
    plan_zamani  timestamptz, rapor_zamani timestamptz,
    onaylandi    boolean NOT NULL DEFAULT false,
    UNIQUE (employee_id, is_gunu)
);

CREATE TABLE daily_plan_items (
    plan_id      uuid REFERENCES daily_plans(id),
    task_id      uuid REFERENCES tasks(id),
    planli       boolean NOT NULL,
    durum        text CHECK (durum IN ('TAMAMLANDI','DEVAM','BLOKE')),
    bloke_nedeni text,
    PRIMARY KEY (plan_id, task_id)
);

CREATE TABLE attachments (
    id             uuid PRIMARY KEY,
    kayit_turu     text NOT NULL CHECK (kayit_turu IN ('GOREV','GUNLUK_RAPOR','SAHA','DUZELTME','IZIN','RAPOR')),
    kayit_id       uuid NOT NULL,
    employee_id    uuid NOT NULL,
    yukleyen       uuid NOT NULL, device_id uuid,
    kaynak         text CHECK (kaynak IN ('CRM','AJAN','MOBIL')),
    dosya_adi      text NOT NULL, mime text NOT NULL, boyut_bayt bigint NOT NULL CHECK (boyut_bayt <= 25 * 1024 * 1024),
    sha256         char(64) NOT NULL,
    depo_anahtari  text NOT NULL,
    yukleme_zamani timestamptz NOT NULL DEFAULT now(),
    cekim_zamani   timestamptz,
    kilit_bitis    timestamptz NOT NULL,
    zaman_damgasi  bytea,
    ozel_nitelikli boolean NOT NULL DEFAULT false,
    durum          text NOT NULL DEFAULT 'AKTIF' CHECK (durum IN ('AKTIF','GERI_CEKILDI','KARANTINA','IMHA'))
);

-- ───────────── Rapor dağıtımı ─────────────

CREATE TABLE api_clients (
    id            uuid PRIMARY KEY, ad text NOT NULL,
    birimler      uuid[] NOT NULL,
    rapor_turleri text[] NOT NULL,
    kisi_bazli    boolean NOT NULL DEFAULT false,
    anahtar_ozeti text NOT NULL,
    aktif         boolean NOT NULL DEFAULT true
);

CREATE TABLE report_subscriptions (
    id            uuid PRIMARY KEY,
    api_client_id uuid NOT NULL REFERENCES api_clients(id),
    rapor_turu    text NOT NULL, siklik text NOT NULL,
    hedef_url     text NOT NULL,
    format        text NOT NULL CHECK (format IN ('json','csv'))
);

-- ───────────── Türetilmiş tablolar ─────────────

CREATE TABLE time_entries (
    id                bigserial PRIMARY KEY,
    employee_id       uuid NOT NULL, is_gunu date NOT NULL,
    baslangic         timestamptz NOT NULL, bitis timestamptz NOT NULL,
    kategori          text NOT NULL CHECK (kategori IN ('TOPLANTI','MOLA','SAHA','DIGER',
                                                      'GOREV','GOREVSIZ','ACIKLANMAMIS')),
    task_id           uuid REFERENCES tasks(id),
    unit_id           uuid REFERENCES org_units(id),
    calendar_event_id uuid REFERENCES calendar_events(id),
    hesaplama_zamani  timestamptz NOT NULL DEFAULT now(),
    CHECK (bitis > baslangic),
    EXCLUDE USING gist (employee_id WITH =, tstzrange(baslangic, bitis) WITH &&)
);

CREATE TABLE daily_summaries (
    employee_id uuid, is_gunu date,
    gelis timestamptz, cikis timestamptz, tahmini_cikis boolean,
    ofis text, gun_durumu text,
    mesai_sn int, net_calisma_sn int, aktif_sn int, toplanti_sn int, mola_sn int,
    saha_sn int, aciklanmamis_sn int, gorev_orani numeric(4,3),
    beklenen_sn int, tatil_calismasi_sn int,
    gunluk_sinir_asildi boolean NOT NULL DEFAULT false,
    PRIMARY KEY (employee_id, is_gunu)
);
