/**
 * Günlük mühür ve zaman damgası (src/evidence), gerçek PostgreSQL ve openssl'li bir test TSA'sıyla.
 * TEST_DATABASE_URL ya da openssl yoksa atlanır.
 */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { CompanyPool, createDb, type Db } from "../src/db/client.js";
import { migrate } from "../src/db/migrate.js";
import { GENESIS, hasProblems, sealDays, sealPreimage, sealRoot, verifySeals } from "../src/evidence/seal.js";
import { parseCertificates, verifyTimestampToken } from "../src/evidence/tsa.js";
import { createTestAuth, type TestAuth } from "./helpers/auth.js";
import { hasOpenssl, startTestTsa, type TestTsa } from "./helpers/tsa.js";

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url || !hasOpenssl())("günlük mühür", () => {
  let pool: pg.Pool;
  let db: Db;
  let tsa: TestTsa;
  let auth: TestAuth;
  let app: Awaited<ReturnType<typeof buildApp>>;
  const ali = randomUUID();
  const ayse = randomUUID();
  const device = randomUUID();
  const ek = randomUUID();
  // 2 ve 3 Kasım'ın verisi; "şimdi" 4 Kasım 01:00 UTC: iki gün de kapanmış.
  const simdi = new Date("2026-11-04T01:00:00Z");

  const olay = (employee: string, tip: string, zaman: string) =>
    pool.query(
      `INSERT INTO agent_events (event_uuid, employee_id, device_id, tip, cihaz_zamani, sunucu_zamani) VALUES ($1, $2, $3, $4, $5, $5)`,
      [randomUUID(), employee, device, tip, zaman],
    );

  beforeAll(async () => {
    const c = new pg.Client({ connectionString: url });
    await c.connect();
    await c.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await c.end();
    await migrate(url!, () => {});
    pool = new CompanyPool({ connectionString: url });
    db = createDb(pool);
    tsa = await startTestTsa();
    await pool.query(
      `INSERT INTO employees (id, crm_personel_id, ad_soyad) VALUES ($1, 'CRM-1', 'Ali Kaya'), ($2, 'CRM-2', 'Ayşe Demir'), ($3, 'CRM-ADMIN', 'Yönetici')`,
      [ali, ayse, randomUUID()],
    );
    await olay(ali, "LOGON", "2026-11-02T06:31:00Z");
    await olay(ali, "LOCK", "2026-11-02T15:02:00Z");
    await olay(ayse, "LOGON", "2026-11-02T06:45:10Z");
    await olay(ali, "UNLOCK", "2026-11-03T06:29:00Z");
    await pool.query(`INSERT INTO audit_log (yapan, islem, hedef, ayrinti, zaman) VALUES ($1, 'DUZELTME_ONAY', $2, '{"b": 1, "a": "x"}', '2026-11-03T09:00:00Z')`, [
      ayse,
      `employee:${ali}`,
    ]);
    await pool.query(
      `INSERT INTO attachments (id, kayit_turu, kayit_id, employee_id, yukleyen, dosya_adi, mime, boyut_bayt, sha256, depo_anahtari, kilit_bitis, yukleme_zamani)
       VALUES ($1, 'RAPOR', $2, $3, $3, 'rapor.pdf', 'application/pdf', 1234, $4, 'k/1', '2027-11-03', '2026-11-03T10:00:00Z')`,
      [ek, randomUUID(), ali, "a".repeat(64)],
    );
    auth = await createTestAuth();
    app = await buildApp(db, { logger: false }, {
      userAuth: auth.userAuth,
      evidence: { tsa: true, trusted: parseCertificates(tsa.caPem) },
    });
  });

  afterAll(async () => {
    await app?.close();
    await tsa?.close();
    await pool?.end();
  });

  it("kapanmış günleri sırayla mühürler, zincirler ve zaman damgası alır", async () => {
    const r = await sealDays(db, simdi, { url: tsa.url });
    expect(r).toEqual({ muhurlenen: 2, damgalanan: 2, damga_hatasi: 0 });
    const { rows } = await pool.query(`SELECT gun::text AS gun, onceki_kok, icerik, kok, olay_sayisi, denetim_sayisi, ek_sayisi, zaman_damgasi FROM evidence_seals ORDER BY gun`);
    expect(rows.map((m) => [m.gun, m.olay_sayisi, m.denetim_sayisi, m.ek_sayisi])).toEqual([
      ["2026-11-02", 3, 0, 0],
      ["2026-11-03", 1, 1, 1],
    ]);
    expect(rows[0].onceki_kok).toBe(GENESIS);
    expect(rows[1].onceki_kok).toBe(rows[0].kok);
    expect(rows[1].kok).toBe(sealRoot(rows[0].kok, rows[1].icerik));
    // Satırlar sıralıdır (çalışan kimliğine göre).
    expect(rows[0].icerik.split("\n")).toEqual(
      [`olay ${ali} 2 `, `olay ${ayse} 1 `].sort().map((p) => expect.stringMatching(new RegExp(`^${p}[0-9a-f]{64}$`))),
    );
    expect(rows[1].icerik).toContain(`denetim 1 employee:${ali} `);
    expect(rows[1].icerik).toContain(`ek ${ek} ${ali} `);
    // Damga kökün kendisini imzalar; kök sertifikayla zincir de doğrulanır.
    const d = await verifyTimestampToken(rows[1].zaman_damgasi, sealPreimage(rows[1].onceki_kok, rows[1].icerik), parseCertificates(tsa.caPem));
    expect(d.zincir).toBe(true);
    expect(d.tsa).toContain("SyncHUB Test TSA");
    await expect(verifyTimestampToken(rows[1].zaman_damgasi, sealPreimage(rows[0].onceki_kok, rows[0].icerik))).rejects.toThrow(/özet/);
    // Damga SyncHUB olmadan da doğrulanabilir (README: openssl ts -verify -digest <kök>).
    const dir = mkdtempSync(join(tmpdir(), "gtts-muhur-"));
    try {
      writeFileSync(join(dir, "damga.tsr"), rows[1].zaman_damgasi);
      writeFileSync(join(dir, "kok.pem"), tsa.caPem);
      const out = execFileSync("openssl", ["ts", "-verify", "-digest", rows[1].kok, "-sha256", "-in", "damga.tsr", "-token_in", "-CAfile", "kok.pem"], { cwd: dir });
      expect(out.toString()).toContain("Verification: OK");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    // Yeniden çalışınca mühürlenmiş gün tekrar mühürlenmez, damgalı mühür yeniden damgalanmaz.
    const once = tsa.istek();
    expect(await sealDays(db, simdi, { url: tsa.url })).toEqual({ muhurlenen: 0, damgalanan: 0, damga_hatasi: 0 });
    expect(tsa.istek()).toBe(once);
  });

  it("kurcalanmamış veride bütün günler tamam", async () => {
    const c = await verifySeals(db, { trusted: parseCertificates(tsa.caPem) });
    expect(c.map((x) => [x.gun, hasProblems(x), x.damga.durum, x.damga.zincir, x.farklar])).toEqual([
      ["2026-11-02", false, "GECERLI", true, []],
      ["2026-11-03", false, "GECERLI", true, []],
    ]);
  });

  it("mühür değiştirilemez ve silinemez", async () => {
    await expect(pool.query(`UPDATE evidence_seals SET icerik = '' WHERE gun = '2026-11-02'`)).rejects.toThrow(/değiştirilemez/);
    await expect(pool.query(`UPDATE evidence_seals SET zaman_damgasi = '\\x00' WHERE gun = '2026-11-02'`)).rejects.toThrow(/değiştirilemez/);
    await expect(pool.query(`DELETE FROM evidence_seals`)).rejects.toThrow(/silinemez/);
    const { rows } = await pool.query(`SELECT has_table_privilege('gtts_imha', 'evidence_seals', 'DELETE') AS imha, has_table_privilege('gtts_app', 'evidence_seals', 'UPDATE') AS app`);
    expect(rows[0]).toEqual({ imha: false, app: false });
  });

  it("değiştirilen, silinen ve sonradan eklenen kayıtları gün ve tür bazında gösterir", async () => {
    // Saat düzeltmesi: Ali'nin 2 Kasım girişi 30 dk erkene alınır; denetim satırı silinir; 3 Kasım'a geriye dönük olay eklenir.
    await pool.query(`UPDATE agent_events SET cihaz_zamani = cihaz_zamani - interval '30 minutes' WHERE employee_id = $1 AND tip = 'LOGON'`, [ali]);
    await pool.query(`DELETE FROM audit_log`);
    await olay(randomUUID(), "LOGON", "2026-11-03T05:00:00Z");
    const c = await verifySeals(db);
    expect(c.map((x) => [x.gun, hasProblems(x), x.zincir, x.kok_tutarli, x.farklar.map((f) => [f.satir.split(" ")[0], f.durum])])).toEqual([
      ["2026-11-02", true, true, true, [["olay", "DEGISMIS"]]],
      ["2026-11-03", true, true, true, [["denetim", "EKSIK"], ["olay", "FAZLA"]]],
    ]);
    expect(c[0]!.farklar[0]!.satir).toContain(ali);
  });

  it("imha edilen kişinin eksik satırları kurcalanma sayılmaz", async () => {
    await pool.query(`DELETE FROM agent_events WHERE employee_id = $1`, [ayse]);
    await pool.query(`UPDATE employees SET imha_zamani = now() WHERE id = $1`, [ayse]);
    const [gun2] = await verifySeals(db, { from: "2026-11-02", to: "2026-11-02" });
    expect(gun2!.farklar.map((f) => [f.satir.split(" ")[1], f.durum]).sort()).toEqual(
      [
        [ali, "DEGISMIS"],
        [ayse, "IMHA"],
      ].sort(),
    );
  });

  it("TSA ulaşılamazsa mühür damgasız kalır, sonraki turda damgalanır", async () => {
    const sonraki = new Date("2026-11-05T01:00:00Z");
    tsa.bozuk(true);
    expect(await sealDays(db, sonraki, { url: tsa.url })).toEqual({ muhurlenen: 1, damgalanan: 0, damga_hatasi: 1 });
    const [m] = await verifySeals(db, { from: "2026-11-04" });
    expect(m!.damga.durum).toBe("YOK");
    expect(m!.zincir).toBe(true);
    tsa.bozuk(false);
    expect(await sealDays(db, sonraki, { url: tsa.url })).toEqual({ muhurlenen: 0, damgalanan: 1, damga_hatasi: 0 });
  });

  it("yönetim ucu yalnızca sayıları döner; damga indirilebilir", async () => {
    const get = async (path: string, roller = ["SISTEM_YONETICISI"]) =>
      app.inject({ method: "GET", url: `/api/v1${path}`, headers: { authorization: `Bearer ${await auth.userToken("CRM-ADMIN", { roller })}` } });
    expect((await get("/admin/evidence-seals?from=2026-11-01&to=2026-11-30", ["IK"])).statusCode).toBe(403);
    expect((await get("/admin/evidence-seals?from=2026-01-01&to=2027-06-30")).statusCode).toBe(400);
    const res = await get("/admin/evidence-seals?from=2026-11-01&to=2026-11-30&dogrula=true");
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.tsa).toBe(true);
    expect(body.muhurler.map((m: { gun: string; dogrulama: { tamam: boolean; farklar: unknown[] } }) => [m.gun, m.dogrulama.tamam, m.dogrulama.farklar])).toEqual([
      ["2026-11-02", false, [{ tur: "olay", durum: "DEGISMIS", sayi: 1 }, { tur: "olay", durum: "IMHA", sayi: 1 }]],
      ["2026-11-03", false, [{ tur: "olay", durum: "FAZLA", sayi: 1 }, { tur: "denetim", durum: "EKSIK", sayi: 1 }]],
      ["2026-11-04", true, []],
    ]);
    expect(JSON.stringify(body)).not.toContain(ali);
    const tsr = await get("/admin/evidence-seals/2026-11-02/timestamp");
    expect(tsr.statusCode).toBe(200);
    expect(tsr.headers["content-type"]).toBe("application/timestamp-reply");
    expect(tsr.rawPayload.length).toBeGreaterThan(500);
    expect((await get("/admin/evidence-seals/2026-10-01/timestamp")).statusCode).toBe(404);
  });
});
