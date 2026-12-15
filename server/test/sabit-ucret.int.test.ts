/**
 * İş başına sabit ücret (0055_sabit_ucret.sql, kullanıcı kararı 9 Aralık 2026): Pod Lideri serbest uzmanın kartına
 * anlaşılan tutarı koyar; atanan kişi koyamaz, tam zamanlının ve Açık Görev kartına konmaz. Kartta onay bekleyen ya da
 * onaylanan beyan varken değişmez. Teslim onaylanınca tutar beyana kilitlenir ve hakedişe SABIT_UCRET kalemi olarak
 * girer; o kartın saati ayrıca ödenmez. TEST_DATABASE_URL tanımlı değilse atlanır; veritabanı sıfırlanır.
 */
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { IP_DEVRI_SURUM } from "@gtts/api";
import { buildApp } from "../src/app.js";
import { CompanyPool, createDb } from "../src/db/client.js";
import { migrate } from "../src/db/migrate.js";
import { appRolePool } from "./helpers/app-role.js";
import { createTestAuth, type TestAuth } from "./helpers/auth.js";

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)("İş başına sabit ücret", () => {
  let pool: pg.Pool;
  let appPool: pg.Pool;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let auth: TestAuth;
  const id = { lider: randomUUID(), ayse: randomUUID(), john: randomUUID() };
  const pod = randomUUID();
  let hafta = "";

  const call = async (kim: string, method: "GET" | "POST" | "PATCH", path: string, payload?: unknown) =>
    app.inject({
      method,
      url: `/api/v1${path}`,
      headers: { authorization: `Bearer ${await auth.userToken(kim)}` },
      ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
    });
  const gorev = async (kim: string, baslik: string, ek: Record<string, unknown> = {}) => {
    const r = await call(kim, "POST", "/tasks", { id: randomUUID(), baslik, ...ek });
    expect(r.statusCode, r.body).toBe(201);
    return r.json() as { id: string; sabit_ucret: unknown };
  };
  const kartOf = async (kim: string, t: string) =>
    ((await call(kim, "GET", "/tasks?durum=HEPSI")).json().gorevler as { id: string; sabit_ucret: unknown }[]).find((g) => g.id === t);
  /** Beyan yazar, haftayı gönderir ve liderin kuyruğundaki o kartın beyanını onaylar. */
  const beyanOnayla = async (t: string, ek: Record<string, unknown>) => {
    const b = await call("P-JOHN", "POST", "/me/declarations", { task_id: t, hafta, ...ek });
    expect(b.statusCode, b.body).toBeLessThan(300);
    expect((await call("P-JOHN", "POST", "/me/declarations/submit", { hafta })).statusCode).toBe(200);
    const d = b.json().id as string;
    const k = await call("P-LIDER", "POST", `/declarations/${d}/decision`, { karar: "ONAYLA" });
    expect(k.statusCode, k.body).toBe(200);
    return d;
  };

  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: url });
    await admin.connect();
    await admin.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await admin.end();
    await migrate(url!, () => {});
    pool = new CompanyPool({ connectionString: url });
    appPool = appRolePool(url!);
    await pool.query(
      `INSERT INTO employees (id, crm_personel_id, ad_soyad, eposta, sehir, saat_dilimi, calisma_turu, aktif, ise_giris) VALUES
         ($1, 'P-LIDER', 'Leyla Lider', 'lider@firma.test', 'İstanbul', 'Europe/Istanbul', 'TAM_ZAMANLI', true, '2020-01-06'),
         ($2, 'P-AYSE', 'Ayşe', 'ayse@firma.test', 'Ankara', 'Europe/Istanbul', 'TAM_ZAMANLI', true, '2020-01-06'),
         ($3, 'P-JOHN', 'John', 'john@firma.test', 'Boston', 'America/New_York', 'SERBEST', true, '2020-01-06')`,
      [id.lider, id.ayse, id.john],
    );
    await pool.query(`INSERT INTO org_units (id, crm_birim_id, ad, tur, yonetici_id) VALUES ($1, 'B-POD', 'Yazılım Pod', 'EKIP', $2)`, [pod, id.lider]);
    for (const k of ["ayse", "john"] as const) {
      await pool.query(`INSERT INTO unit_memberships (employee_id, unit_id, baslangic) VALUES ($1, $2, '2020-01-06')`, [id[k], pod]);
    }
    hafta = (await pool.query(`SELECT date_trunc('week', now() AT TIME ZONE 'America/New_York')::date::text AS h`)).rows[0].h;
    auth = await createTestAuth();
    app = await buildApp(createDb(appPool), { logger: false }, { userAuth: auth.userAuth, agentAuth: auth.agentAuth });
  });

  afterAll(async () => {
    await app?.close();
    await appPool?.end();
    await pool?.end();
  });

  it("ücreti Pod Lideri yalnızca serbest uzmanın kartına koyar; atanan koyamaz, ekip arkadaşı görmez", async () => {
    const kendi = await call("P-JOHN", "POST", "/tasks", { id: randomUUID(), baslik: "Kendi işim", sabit_ucret: { tutar: 500, para_birimi: "USD" } });
    expect(kendi.statusCode).toBe(403);
    expect(kendi.json().hata).toBe("Kartın sabit ücretini atanan kişi belirlemez");
    const tam = await call("P-LIDER", "POST", "/tasks", { id: randomUUID(), baslik: "Ayşe'nin işi", atanan_id: id.ayse, sabit_ucret: { tutar: 500, para_birimi: "USD" } });
    expect(tam.statusCode).toBe(409);
    expect(tam.json().hata).toBe("Sabit ücret yalnızca serbest uzmanın kartına konur");
    expect((await call("P-LIDER", "POST", "/tasks", { id: randomUUID(), baslik: "Kuruşlu", atanan_id: id.john, sabit_ucret: { tutar: 1.005, para_birimi: "USD" } })).statusCode).toBe(400);

    const t = await gorev("P-LIDER", "Fatura modülü", { atanan_id: id.john, story_point: 8, sabit_ucret: { tutar: 800, para_birimi: "USD" } });
    expect(t.sabit_ucret).toEqual({ tutar: 800, para_birimi: "USD" });
    expect(await kartOf("P-JOHN", t.id)).toMatchObject({ sabit_ucret: { tutar: 800, para_birimi: "USD" } });
    // Ekip arkadaşı kartı görür, ücreti görmez.
    expect(await kartOf("P-AYSE", t.id)).toMatchObject({ sabit_ucret: null });
    const bildirim = await pool.query(`SELECT baslik, govde FROM notifications WHERE alici_id = $1 AND anahtar LIKE 'gorev-ucret:%'`, [id.john]);
    expect(bildirim.rows).toEqual([
      { baslik: "Sabit ücret: Fatura modülü", govde: "Leyla Lider kartın sabit ücretini 800 USD olarak belirledi; teslim onaylanınca hakedişine girer" },
    ]);

    expect((await call("P-JOHN", "PATCH", `/tasks/${t.id}`, { sabit_ucret: { tutar: 2000, para_birimi: "USD" } })).statusCode).toBe(403);
    // Aynı ücret değişiklik sayılmaz.
    expect((await call("P-JOHN", "PATCH", `/tasks/${t.id}`, { baslik: "Fatura modülü (v2)", sabit_ucret: { tutar: 800, para_birimi: "USD" } })).statusCode).toBe(200);
    const yeni = await call("P-LIDER", "PATCH", `/tasks/${t.id}`, { sabit_ucret: { tutar: 1000, para_birimi: "EUR" } });
    expect(yeni.statusCode, yeni.body).toBe(200);
    expect(yeni.json().sabit_ucret).toEqual({ tutar: 1000, para_birimi: "EUR" });
    const devret = await call("P-LIDER", "PATCH", `/tasks/${t.id}`, { atanan_id: id.ayse });
    expect(devret.statusCode).toBe(409);
    expect(devret.json().hata).toBe("Sabit ücret yalnızca serbest uzmanın kartına konur; başkasına atamadan önce ücreti kaldır");

    const kayit = await pool.query(`SELECT ayrinti FROM audit_log WHERE islem = 'GOREV_SABIT_UCRET' AND hedef = $1 ORDER BY id`, [t.id]);
    expect(kayit.rows.map((r) => r.ayrinti)).toEqual([
      { atanan: id.john, eski: null, yeni: { tutar: 800, para_birimi: "USD" } },
      { atanan: id.john, eski: { tutar: 800, para_birimi: "USD" }, yeni: { tutar: 1000, para_birimi: "EUR" } },
    ]);
  });

  it("onay bekleyen beyan ücreti kilitler; teslim onayında ücret hakedişe girer, o kartın saati ödenmez", async () => {
    const ucretli = await gorev("P-LIDER", "Raporlama modülü", { atanan_id: id.john, sabit_ucret: { tutar: 1200, para_birimi: "EUR" } });
    const saatlik = await gorev("P-LIDER", "Destek", { atanan_id: id.john });

    // Serbest uzmanın kart listesi ücreti gösterir.
    const mine = (await call("P-JOHN", "GET", "/me/declarations")).json();
    expect(mine.kartlar.find((k: { id: string }) => k.id === ucretli.id).sabit_ucret).toEqual({ tutar: 1200, para_birimi: "EUR" });

    // Geçen haftanın saat beyanı onay beklerken ücret değişmez.
    const d = new Date(`${hafta}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() - 7);
    const gecen = d.toISOString().slice(0, 10);
    const b = await call("P-JOHN", "POST", "/me/declarations", { task_id: ucretli.id, hafta: gecen, dakika: 240 });
    expect(b.statusCode, b.body).toBe(201);
    expect((await call("P-JOHN", "POST", "/me/declarations/submit", { hafta: gecen })).statusCode).toBe(200);
    const kilit = await call("P-LIDER", "PATCH", `/tasks/${ucretli.id}`, { sabit_ucret: { tutar: 1500, para_birimi: "EUR" } });
    expect(kilit.statusCode).toBe(409);
    expect(kilit.json().hata).toBe("Kartta onay bekleyen ya da onaylanan beyan var: sabit ücret iş başlamadan anlaşılır, artık değişmez");
    expect((await call("P-LIDER", "PATCH", `/tasks/${ucretli.id}`, { sabit_ucret: null })).statusCode).toBe(409);
    expect((await call("P-LIDER", "POST", `/declarations/${b.json().id}/decision`, { karar: "ONAYLA" })).statusCode).toBe(200);

    const saatBeyani = await beyanOnayla(saatlik.id, { dakika: 90 });
    const teslim = await beyanOnayla(ucretli.id, { dakika: 0, teslim: true, ip_devri_surum: IP_DEVRI_SURUM });

    const kararlar = (await call("P-LIDER", "GET", "/declarations?durum=KARARLI")).json().beyanlar as { id: string; sabit_ucret: unknown; gorev: { sabit_ucret: unknown } }[];
    expect(kararlar.find((d) => d.id === teslim)).toMatchObject({ sabit_ucret: { tutar: 1200, para_birimi: "EUR" }, gorev: { sabit_ucret: { tutar: 1200, para_birimi: "EUR" } } });
    expect(kararlar.find((d) => d.id === b.json().id)).toMatchObject({ sabit_ucret: null });
    expect((await pool.query(`SELECT durum FROM tasks WHERE id = $1`, [ucretli.id])).rows[0].durum).toBe("TAMAMLANDI");
    expect(
      (await pool.query(`SELECT ayrinti->'sabit_ucret' AS u FROM audit_log WHERE islem = 'BEYAN_ONAY' AND hedef = $1`, [`work_declaration:${teslim}`])).rows[0].u,
    ).toEqual({ tutar: 1200, para_birimi: "EUR" });

    const kalemler = (await call("P-JOHN", "GET", "/me/payouts")).json().bekleyen.kalemler as {
      kalem: string;
      kaynak_id: string;
      miktar: number;
      tutar: number;
      para_birimi: string;
    }[];
    expect(kalemler.filter((k) => k.kalem === "SABIT_UCRET")).toEqual([
      expect.objectContaining({ kaynak_id: teslim, aciklama: "Raporlama modülü", miktar: 1, tutar: 1200, para_birimi: "EUR" }),
    ]);
    // Sabit ücretli kartın 4 saati ödenmez; saatlik kartın 1,5 saati gelir.
    expect(kalemler.filter((k) => k.kalem === "SAAT").map((k) => [k.kaynak_id, k.miktar])).toEqual([[saatBeyani, 1.5]]);

    // Teslimden sonra da değişmez.
    expect((await call("P-LIDER", "PATCH", `/tasks/${ucretli.id}`, { sabit_ucret: { tutar: 1, para_birimi: "EUR" } })).statusCode).toBe(409);
    // Onaylanan beyandaki tutar elle de değiştirilemez (onaylanan beyan değişmez).
    await expect(pool.query(`UPDATE work_declarations SET sabit_ucret = 1 WHERE id = $1`, [teslim])).rejects.toThrow(/Onaylanan iş beyanı değişmez/);
  });

  it("Açık Görev kartına sabit ücret konmaz (ücreti ilandaki ödüldür)", async () => {
    const ilan = randomUUID();
    const y = await call("P-LIDER", "POST", "/bounties", { id: ilan, baslik: "Acil entegrasyon", aciklama: "", story_point: 3, odul: 100, para_birimi: "USD" });
    expect(y.statusCode, y.body).toBe(201);
    const al = await call("P-JOHN", "POST", `/bounties/${ilan}/claim`);
    expect(al.statusCode, al.body).toBe(200);
    const r = await call("P-LIDER", "PATCH", `/tasks/${al.json().task_id}`, { sabit_ucret: { tutar: 300, para_birimi: "USD" } });
    expect(r.statusCode).toBe(409);
    expect(r.json().hata).toBe("Açık Görev kartının ücreti ilandaki ödüldür; karta sabit ücret konmaz");
  });
});
