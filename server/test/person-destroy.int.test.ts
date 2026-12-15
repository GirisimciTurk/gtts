/**
 * Kişi bazında imha (şartname v2 → İmha). İmha gtts_imha rolüyle çalıştırılır: yetkiler ve satır
 * güvenliği gerçekten bu rolle denenir. TEST_DATABASE_URL yoksa atlanır.
 */
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { CompanyPool, createDb } from "../src/db/client.js";
import { migrate } from "../src/db/migrate.js";
import { FsStore } from "../src/attachments/store.js";
import { destroyPersons, duePersons, KEPT, PERSON_PLAN } from "../src/destruction/person.js";
import { createTestAuth, type TestAuth } from "./helpers/auth.js";

const url = process.env.TEST_DATABASE_URL;
const NOW = new Date("2026-12-03T09:00:00Z");

describe.skipIf(!url)("kişi bazında imha", () => {
  let pool: pg.Pool;
  let imhaPool: pg.Pool;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let auth: TestAuth;
  let dir: string;
  let store: FsStore;
  const giden = randomUUID(); // 2020-11-01'de ayrıldı: süresi doldu
  const yeni = randomUUID(); // 2021-06-01'de ayrıldı: süresi dolmadı
  const mudur = randomUUID(); // çalışıyor
  const cihaz = randomUUID();
  const gorevGiden = randomUUID(); // müdürün gidene açtığı görev: silinir
  const gorevMudur = randomUUID(); // gidenin müdüre açtığı görev: kalır
  const izinGiden = randomUUID();
  const izinMudur = randomUUID(); // gidenin onayladığı izin: kalır
  const ekGiden = randomUUID();
  const ekMudur = randomUUID(); // gidenin müdürün kaydına yüklediği ek: kalır
  const soruGiden = randomUUID(); // gidenin adıyla sorduğu soru: adsızlaşır, müdürün yanıtıyla kalır
  const soruMudur = randomUUID();
  const yanitMudur = randomUUID();
  const yanitGiden = randomUUID(); // gidenin yanıtı: silinir
  const ilan = randomUUID(); // müdürün ilanı, gidenin üstlendiği: ilan ve kartı kalır, üstlenen boşalır
  const ilanKarti = randomUUID();
  const beyanGiden = randomUUID(); // gidenin onaylanan iş beyanı: silinir (müdürün kararı onunla gider)

  const q = (text: string, values: unknown[] = []) => pool.query(text, values);
  const count = async (text: string, values: unknown[] = []) => Number((await q(`SELECT count(*) AS n FROM ${text}`, values)).rows[0].n);

  beforeAll(async () => {
    const c = new pg.Client({ connectionString: url });
    await c.connect();
    await c.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await c.end();
    await migrate(url!, () => {});
    pool = new CompanyPool({ connectionString: url });
    imhaPool = new CompanyPool({ connectionString: url, options: "-c role=gtts_imha" });
    dir = await mkdtemp(join(tmpdir(), "gtts-imha-"));
    store = new FsStore(dir);

    await q(
      `INSERT INTO employees (id, crm_personel_id, ad_soyad, eposta, dogum_tarihi, ise_giris, ayrilis, aktif, sehir) VALUES
        ($1, 'CRM-GIDEN', 'Giden Kişi', 'giden@sirket.com', '1990-01-01', '2018-01-01', '2020-11-01', false, 'Berlin'),
        ($2, 'CRM-YENI', 'Yeni Giden', 'yeni@sirket.com', NULL, NULL, '2021-06-01', false, NULL),
        ($3, 'CRM-MUDUR', 'Müdür', 'mudur@sirket.com', NULL, NULL, NULL, true, NULL),
        ($4, 'CRM-IK', 'İK', 'ik@sirket.com', NULL, NULL, NULL, true, NULL)`,
      [giden, yeni, mudur, randomUUID()],
    );
    const birim = randomUUID();
    await q(`INSERT INTO org_units (id, ad, tur) VALUES ($1, 'Satış', 'EKIP')`, [birim]);
    await q(`INSERT INTO unit_memberships (employee_id, unit_id, baslangic) VALUES ($1, $2, '2018-01-01'), ($3, $2, '2018-01-01')`, [giden, birim, mudur]);
    await q(`INSERT INTO devices (id, employee_id, platform, sahiplik, sertifika_parmakizi) VALUES ($1, $2, 'linux', 'SIRKET', 'pz-1')`, [cihaz, giden]);
    // Ham olaylar eski bir aylık bölümde: imhadan sonra bölüm boşalır ve kaldırılır.
    await q(`SELECT gtts_ensure_month_partition('2020-10-01')`);
    const olay = randomUUID();
    await q(
      `INSERT INTO agent_events (event_uuid, employee_id, device_id, tip, cihaz_zamani, sunucu_zamani) VALUES ($1, $2, $3, 'LOGON', '2020-10-15T06:00:00Z', '2020-10-15T06:00:01Z')`,
      [olay, giden, cihaz],
    );
    await q(`INSERT INTO agent_event_ids (device_id, event_uuid) VALUES ($1, $2)`, [cihaz, olay]);
    await q(`INSERT INTO daily_summaries (employee_id, is_gunu) VALUES ($1, '2020-10-15'), ($2, '2020-10-15')`, [giden, mudur]);
    await q(`INSERT INTO tasks (id, atanan_id, olusturan_id, baslik) VALUES ($1, $2, $3, 'Teklif'), ($4, $3, $2, 'Rapor')`, [gorevGiden, giden, mudur, gorevMudur]);
    await q(
      `INSERT INTO time_entries (employee_id, is_gunu, baslangic, bitis, kategori, task_id) VALUES ($1, '2020-10-15', '2020-10-15T06:00:00Z', '2020-10-15T07:00:00Z', 'GOREV', $2)`,
      [giden, gorevGiden],
    );
    const plan = randomUUID();
    await q(`INSERT INTO daily_plans (id, employee_id, is_gunu) VALUES ($1, $2, '2020-10-15')`, [plan, giden]);
    await q(`INSERT INTO daily_plan_items (plan_id, task_id, planli) VALUES ($1, $2, true)`, [plan, gorevGiden]);
    await q(
      `INSERT INTO leave_requests (id, employee_id, leave_type_id, baslangic, bitis, durum, talep_eden, onaylayan) VALUES
        ($1, $2, 1, '2020-08-03T06:00:00Z', '2020-08-04T06:00:00Z', 'ONAYLANDI', $2, $3),
        ($4, $3, 1, '2020-09-07T06:00:00Z', '2020-09-08T06:00:00Z', 'ONAYLANDI', $3, $2)`,
      [izinGiden, giden, mudur, izinMudur],
    );
    await q(`INSERT INTO access_log (goruntuleyen, hedef_employee, kapsam) VALUES ($1, $2, 'ZAMAN_CIZELGESI'), ($2, $1, 'ZAMAN_CIZELGESI')`, [mudur, giden]);
    await q(
      `INSERT INTO audit_log (yapan, islem, hedef) VALUES ($1::uuid, 'IZIN_BAKIYE_DUZELTME', 'employee:' || $2::text),
         ($1::uuid, 'IZIN_TALEP', 'leave_request:' || $3::text), ($2::uuid, 'IZIN_TALEP', 'leave_request:' || $4::text)`,
      [mudur, giden, izinGiden, izinMudur],
    );
    await q(`INSERT INTO notifications (alici_id, tur, anahtar, baslik, govde) VALUES ($1, 'ISTISNA', 'k1', 'b', 'g')`, [giden]);
    // Soru Sor: gidenin adıyla sorduğu soru (müdürün yanıtı seçili) ve müdürün sorusuna gidenin seçilen yanıtı.
    await q(
      `INSERT INTO questions (id, tur, baslik, metin, soran_id) VALUES ($1, 'SORU', 'Gidenin sorusu', '', $2), ($3, 'SORU', 'Müdürün sorusu', '', $4)`,
      [soruGiden, giden, soruMudur, mudur],
    );
    await q(
      `INSERT INTO question_answers (id, soru_id, yazan_id, metin) VALUES ($1, $2, $3, 'Müdürün yanıtı'), ($4, $5, $6, 'Gidenin yanıtı')`,
      [yanitMudur, soruGiden, mudur, yanitGiden, soruMudur, giden],
    );
    await q(`UPDATE questions SET secilen_yanit_id = CASE id WHEN $1::uuid THEN $2::uuid ELSE $3::uuid END`, [soruGiden, yanitMudur, yanitGiden]);
    // Açık Görev Pazarı: müdürün ilanını giden üstlendi, teslimi onaylandı.
    await q(`INSERT INTO tasks (id, atanan_id, olusturan_id, baslik, story_point) VALUES ($1, $2, $3, 'İlan işi', 5)`, [ilanKarti, giden, mudur]);
    await q(
      `INSERT INTO bounties (id, baslik, story_point, odul, para_birimi, yayimlayan_id, alan_id, alinma_zamani, task_id)
       VALUES ($1, 'İlan işi', 5, 100, 'USD', $2, $3, '2020-10-01', $4)`,
      [ilan, mudur, giden, ilanKarti],
    );
    await q(
      `INSERT INTO work_declarations (id, employee_id, task_id, hafta, dakika, teslim, ip_devri_surum, ip_devri_zamani, story_point, durum,
                                      gonderme_zamani, karar_veren_id, karar_zamani)
       VALUES ($1, $2, $3, '2020-09-28', 120, true, 'IPD-2026-12', '2020-10-02', 5, 'ONAYLANDI', '2020-10-02', $4, '2020-10-03')`,
      [beyanGiden, giden, ilanKarti, mudur],
    );
    await q(`INSERT INTO audit_log (yapan, islem, hedef, ayrinti) VALUES ($1, 'BEYAN_ONAY', $2, '{}')`, [mudur, `work_declaration:${beyanGiden}`]);
    // Başarı Puanı: kalemleri ve ödülü silinir.
    await q(`INSERT INTO achievement_entries (employee_id, gun, tur, miktar, bp, kaynak_id) VALUES ($1, '2020-10-03', 'BEYAN', 120, 4, $2)`, [giden, beyanGiden]);
    await q(`INSERT INTO achievement_awards (tur, donem, employee_id, bp, katki, tutar, calisma_turu) VALUES ('GUNUN_YILDIZI', '2020-10-03', $1, 4, 4, 25, 'TAM_ZAMANLI')`, [giden]);
    // Kahve Ruleti: katılımı ve üyeliği silinir; eşleşme müdürle kalır. Demo Day: oyu, işi (müdürün oyuyla),
    // teşekkür notu silinir; aday gösterdiği müdürün işi kalır, gösteren boşalır.
    await q(`INSERT INTO coffee_optins (employee_id) VALUES ($1)`, [giden]);
    await q(`INSERT INTO coffee_rounds (hafta, katilimci) VALUES ('2020-09-28', 2)`);
    const kahve = (await q(`INSERT INTO coffee_matches (hafta) VALUES ('2020-09-28') RETURNING id`)).rows[0].id as string;
    await q(`INSERT INTO coffee_members (match_id, hafta, employee_id) VALUES ($1, '2020-09-28', $2), ($1, '2020-09-28', $3)`, [kahve, giden, mudur]);
    const isi = (await q(
      `INSERT INTO demo_entries (hafta, sahip_id, oneren_id, baslik, sira) VALUES ('2020-09-28', $1, $1, 'Gidenin işi', 1) RETURNING id`, [giden],
    )).rows[0].id as string;
    const mudurunIsi = (await q(
      `INSERT INTO demo_entries (hafta, sahip_id, oneren_id, baslik, sira) VALUES ('2020-09-28', $1, $2, 'Müdürün işi', 2) RETURNING id`, [mudur, giden],
    )).rows[0].id as string;
    await q(`INSERT INTO demo_votes (hafta, employee_id, entry_id) VALUES ('2020-09-28', $1, $2), ('2020-09-28', $3, $4)`, [giden, mudurunIsi, mudur, isi]);
    // Aldığı kupanın ve sahnesi silinen sunumun denetim satırları gidenin adını taşır: silinir.
    const kupa = (await q(
      `INSERT INTO recognitions (id, alan_id, veren_id, kupa, puan, mesaj, hafta) VALUES (gen_random_uuid(), $1, $2, 'KRIZ', 10, 'Teşekkürler', '2020-09-28') RETURNING id`,
      [giden, mudur],
    )).rows[0].id as string;
    await q(
      `INSERT INTO audit_log (yapan, islem, hedef, ayrinti) VALUES ($1, 'KUPA_VER', $2, jsonb_build_object('alan_id', $3::text)), ($1, 'DEMO_DAY_SAHNE', $4, '{}')`,
      [mudur, `recognition:${kupa}`, giden, `demo_entry:${isi}`],
    );
    await q(`INSERT INTO demo_thanks (hafta, employee_id, metin) VALUES ('2020-09-28', $1, 'Hepinize teşekkürler')`, [giden]);
    // Hakediş: profili, hakedişi ve kalemi silinir; ayın kaydı (kesinleştiren müdür) kalır.
    await q(`INSERT INTO payment_profiles (employee_id, ulke, para_birimi, guncelleyen) VALUES ($1, 'TR', 'TRY', $2)`, [giden, mudur]);
    await q(`INSERT INTO payout_runs (ay, kur_eur, kur_try, kesinlestiren_id) VALUES ('2020-10-01', 0.85, 8, $1)`, [mudur]);
    const hakedis = (await q(
      `INSERT INTO payouts (ay, employee_id, calisma_turu, odeme_turu, para_birimi, toplam, durum) VALUES ('2020-10-01', $1, 'TAM_ZAMANLI', 'PERFORMANS_PRIMI', 'TRY', 200, 'BORDRO') RETURNING id`,
      [giden],
    )).rows[0].id as string;
    await q(
      `INSERT INTO payout_lines (payout_id, employee_id, kalem, kaynak_id, gun, miktar, birim_tutar, tutar, para_birimi, odeme_tutari, bekletildi)
       VALUES ($1, $2, 'BASARI_ODULU', gen_random_uuid(), '2020-10-03', 1, 25, 25, 'USD', 200, false)`,
      [hakedis, giden],
    );
    await q(`INSERT INTO employee_preferences (employee_id, dil, bolge, saat_sistemi, para_birimi, hafta_baslangici) VALUES ($1, 'tr', 'tr-TR', 24, 'TRY', 1)`, [giden]);
    // Ekler: dosyası depoda, kilidi ayrılış + 6 yıl.
    for (const [id, sahip, yukleyen] of [[ekGiden, giden, giden], [ekMudur, mudur, giden]] as const) {
      await store.put(`ekler/${id}`, Buffer.from(`dosya ${id}`));
      await q(
        `INSERT INTO attachments (id, kayit_turu, kayit_id, employee_id, yukleyen, dosya_adi, mime, boyut_bayt, sha256, depo_anahtari, kilit_bitis)
         VALUES ($1, 'GOREV', $2, $3, $4, 'a.pdf', 'application/pdf', 10, repeat('a', 64), $5, '2026-11-01T00:00:00Z')`,
        [id, randomUUID(), sahip, yukleyen, `ekler/${id}`],
      );
    }
    auth = await createTestAuth();
    app = await buildApp(createDb(pool), { logger: false }, { userAuth: auth.userAuth });
  });

  afterAll(async () => {
    await app?.close();
    await imhaPool?.end();
    await pool?.end();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it("kapsam: kişiye bağlı her kolon ya silme planında ya da gerekçesiyle kalanlarda; imha rolünün yetkisi ve politikası var", async () => {
    const cols = (
      await q(`
        SELECT DISTINCT c.conrelid::regclass::text || '.' || a.attname AS k
        FROM pg_constraint c JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
        WHERE c.contype = 'f' AND c.confrelid = 'employees'::regclass
          AND NOT EXISTS (SELECT 1 FROM pg_inherits i WHERE i.inhrelid = c.conrelid)
        UNION
        SELECT table_name || '.' || column_name FROM information_schema.columns
        WHERE table_schema = 'public' AND data_type = 'uuid'
          AND column_name IN ('employee_id', 'hedef_employee', 'alici_id', 'goruntuleyen', 'yapan', 'yukleyen', 'onaylayan', 'talep_eden', 'olusturan', 'olusturan_id', 'atanan_id')
          AND table_name NOT IN (SELECT relname FROM pg_class WHERE relkind = 'v' OR relispartition)`)
    ).rows.map((r) => r.k as string);
    const covered = new Set([...PERSON_PLAN.flatMap((s) => s.kolonlar), ...Object.keys(KEPT)]);
    expect(cols.filter((k) => !covered.has(k)), "silme planına ya da KEPT'e eklenmeli").toEqual([]);

    for (const { tablo } of PERSON_PLAN) {
      const { rows } = await q(`SELECT has_table_privilege('gtts_imha', $1, 'DELETE') AS ok`, [tablo]);
      expect(rows[0].ok, `${tablo}: gtts_imha DELETE`).toBe(true);
    }
    const eksik = await q(`
      SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') AND c.relrowsecurity AND NOT c.relispartition
        AND NOT EXISTS (SELECT 1 FROM pg_policy p JOIN pg_roles r ON r.oid = ANY(p.polroles)
                        WHERE p.polrelid = c.oid AND r.rolname = 'gtts_imha')`);
    expect(eksik.rows.map((r) => r.relname), "imha politikası eksik").toEqual([]);
  });

  it("yalnızca saklama süresi dolan kişi listelenir", async () => {
    const due = await duePersons(createDb(imhaPool), NOW);
    expect(due).toEqual([{ id: giden, sirket_id: "00000000-0000-4000-8000-000000000001", crm_personel_id: "CRM-GIDEN", ayrilis: "2020-11-01" }]);
  });

  it("kilidi bitmemiş dosyası olan kişiye dokunulmaz", async () => {
    const { kisiler } = await destroyPersons(createDb(imhaPool), store, "görevli", new Date("2026-10-31T20:00:00Z"));
    // İstanbul saatiyle 31 Ekim 23:00: süre henüz dolmadı, kimse yok.
    expect(kisiler).toEqual([]);
    await q(`UPDATE attachments SET kilit_bitis = '2027-01-01' WHERE id = $1`, [ekGiden]);
    const r = await destroyPersons(createDb(imhaPool), store, "görevli", NOW);
    expect(r.kisiler[0]).toMatchObject({ employee_id: giden, hata: expect.stringContaining("kilidi henüz bitmedi") });
    expect(await count(`employees WHERE id = $1 AND imha_zamani IS NULL AND ad_soyad = 'Giden Kişi'`, [giden])).toBe(1);
    await q(`UPDATE attachments SET kilit_bitis = '2026-11-01' WHERE id = $1`, [ekGiden]);
  });

  it("kişinin verisi ve dosyaları silinir, başkalarının kaydındaki işlemleri kalır, satır anonimleşir, tutanak yazılır", async () => {
    const { kisiler, kaldirilan_bolumler } = await destroyPersons(createDb(imhaPool), store, "Test Görevlisi", NOW);
    expect(kisiler).toHaveLength(1);
    const k = kisiler[0]!;
    expect(k.hata).toBeUndefined();
    expect(k).toMatchObject({ crm_personel_id: "CRM-GIDEN", dosya_sayisi: 1, silinen_surum: 1 });
    expect(k.silinen).toMatchObject({
      agent_events: 1, agent_event_ids: 1, devices: 1, daily_summaries: 1, time_entries: 1, daily_plans: 1, daily_plan_items: 1,
      tasks: 1, leave_requests: 1, access_log: 1, audit_log: 5, notifications: 1, employee_preferences: 1, unit_memberships: 1, attachments: 1,
      work_declarations: 1, bounties: 1, achievement_entries: 1, achievement_awards: 1, payment_profiles: 1, payouts: 1, payout_lines: 1,
      coffee_optins: 1, coffee_members: 1, demo_votes: 2, demo_entries: 2, demo_thanks: 1,
    });
    expect(kaldirilan_bolumler).toContain("agent_events_2020_10");

    // Silinenler.
    for (const t of ["agent_events", "devices", "daily_plans", "notifications", "employee_preferences", "unit_memberships", "time_entries"]) {
      expect(await count(`${t} WHERE ${t === "notifications" ? "alici_id" : "employee_id"} = $1`, [giden]), t).toBe(0);
    }
    await expect(stat(join(dir, "ekler", ekGiden))).rejects.toThrow();
    // Kalanlar: başkasının kaydı.
    expect(await count(`daily_summaries WHERE employee_id = $1`, [mudur])).toBe(1);
    expect(await count(`tasks WHERE id = $1 AND olusturan_id = $2`, [gorevMudur, giden])).toBe(1);
    expect(await count(`leave_requests WHERE id = $1 AND onaylayan = $2`, [izinMudur, giden])).toBe(1);
    expect(await count(`access_log WHERE goruntuleyen = $1`, [giden])).toBe(1);
    expect(await count(`audit_log WHERE yapan = $1`, [giden])).toBe(1);
    expect(await count(`attachments WHERE id = $1`, [ekMudur])).toBe(1);
    // Soru Sor: gidenin sorusu müdürün yanıtıyla kalır ama adsızlaşır; gidenin yanıtı silinir, müdürün sorusundaki seçim boşalır.
    expect((await q(`SELECT soran_id, anonim, secilen_yanit_id FROM questions WHERE id = $1`, [soruGiden])).rows).toEqual([
      { soran_id: null, anonim: true, secilen_yanit_id: yanitMudur },
    ]);
    expect(await count(`question_answers WHERE yazan_id = $1`, [giden])).toBe(0);
    expect((await q(`SELECT secilen_yanit_id FROM questions WHERE id = $1`, [soruMudur])).rows).toEqual([{ secilen_yanit_id: null }]);
    // İş beyanı silinir (onaylanmış olsa da; denetim satırıyla); ilan ve kartı kalır, üstlenen boşalır.
    expect(await count(`work_declarations WHERE id = $1`, [beyanGiden])).toBe(0);
    expect(await count(`achievement_entries WHERE employee_id = $1`, [giden])).toBe(0);
    expect(await count(`achievement_awards WHERE employee_id = $1`, [giden])).toBe(0);
    expect(await count(`payouts WHERE employee_id = $1`, [giden])).toBe(0);
    expect(await count(`payment_profiles WHERE employee_id = $1`, [giden])).toBe(0);
    expect(await count(`payout_runs WHERE ay = '2020-10-01'`)).toBe(1);
    expect(await count(`coffee_members WHERE employee_id = $1`, [mudur])).toBe(1);
    expect(await count(`demo_entries WHERE sahip_id = $1 AND oneren_id IS NULL`, [mudur])).toBe(1);
    expect(await count(`demo_entries WHERE sahip_id = $1`, [giden])).toBe(0);
    expect(await count(`demo_votes`)).toBe(0);
    expect(await count(`audit_log WHERE hedef = $1`, [`work_declaration:${beyanGiden}`])).toBe(0);
    expect(await count(`audit_log WHERE islem IN ('KUPA_VER', 'DEMO_DAY_SAHNE')`)).toBe(0);
    expect((await q(`SELECT alan_id, task_id, yayimlayan_id FROM bounties WHERE id = $1`, [ilan])).rows).toEqual([
      { alan_id: null, task_id: ilanKarti, yayimlayan_id: mudur },
    ]);
    expect(await count(`tasks WHERE id = $1`, [ilanKarti])).toBe(1);
    expect((await stat(join(dir, "ekler", ekMudur))).isFile()).toBe(true);
    expect(await count(`pg_class WHERE relname = 'agent_events_2020_10'`)).toBe(0);

    // Çalışan satırı: kimlik kalır, kişisel alanlar boş.
    const { rows: [e] } = await q(`SELECT crm_personel_id, ad_soyad, eposta, dogum_tarihi, sehir, ise_giris, ayrilis::text, imha_zamani FROM employees WHERE id = $1`, [giden]);
    expect(e).toMatchObject({ crm_personel_id: `IMHA-${giden}`, ad_soyad: null, eposta: null, dogum_tarihi: null, sehir: null, ise_giris: null, ayrilis: "2020-11-01" });
    expect(e.imha_zamani).toEqual(NOW);
    expect(await count(`audit_log WHERE islem = 'KISI_IMHA' AND hedef = $1`, [`person_destruction:${k.tutanak}`])).toBe(1);

    // Süresi dolmayan kişiye dokunulmadı; ikinci çalıştırma bir şey yapmaz.
    expect(await count(`employees WHERE id = $1 AND ad_soyad = 'Yeni Giden'`, [yeni])).toBe(1);
    expect((await destroyPersons(createDb(imhaPool), store, "Test Görevlisi", NOW)).kisiler).toEqual([]);
  });

  it("İK tutanakları görür; CRM aynı kişiyi yeniden gönderirse reddedilir", async () => {
    const get = async (roller: string[]) =>
      app.inject({ method: "GET", url: "/api/v1/person-destructions", headers: { authorization: `Bearer ${await auth.userToken("CRM-IK", { roller })}` } });
    expect((await get([])).statusCode).toBe(403);
    const res = await get(["IK"]);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      bekleyen: 0,
      imhalar: [{ crm_personel_id: "CRM-GIDEN", ayrilis: "2020-11-01", imha_hesabi: "Test Görevlisi", dosya_sayisi: 1, silinen: { agent_events: 1 } }],
    });
    expect(JSON.stringify(res.json())).not.toMatch(/Giden Kişi|giden@/);

    const sync = await app.inject({
      method: "POST",
      url: "/api/v1/sync/employees",
      headers: { authorization: `Bearer ${await auth.serviceToken()}` },
      payload: {
        birimler: [],
        personel: [{
          crm_personel_id: "CRM-GIDEN", ad_soyad: "Giden Kişi", eposta: "giden@sirket.com", ofis_kodu: null, ulke: "TR",
          saat_dilimi: "Europe/Istanbul", mesai_baslangic: null, mesai_bitis: null, calisma_gunleri: [1, 2, 3, 4, 5],
          ise_giris: null, dogum_tarihi: null, ayrilis: "2020-11-01", aktif: false, ekip: null,
        }],
        vekaletler: [],
      },
    });
    expect(sync.json().hatalar).toEqual([{ kayit: "personel:CRM-GIDEN", hata: expect.stringContaining("imha edildi") }]);
    expect(await count(`employees WHERE ad_soyad = 'Giden Kişi'`)).toBe(0);
  });
});
