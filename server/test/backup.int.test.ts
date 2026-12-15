/**
 * Günlük şifreli yedek (şartname v2 → Operasyon). Gerçek pg_dump ile; TEST_DATABASE_URL yoksa atlanır.
 * pg_dump PATH'te olmalı ya da TEST_PG_DUMP (CI: test/helpers/pg-dump-docker.sh, PostgreSQL 16). TEST_RESTORE_SCRIPT=1 ise ofisteki aylık geri yükleme
 * betiği (deploy/ofis/yedek-dogrula.sh) Docker ile gerçekten çalıştırılır.
 */
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { Decrypter, generateIdentity, identityToRecipient } from "age-encryption";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FsStore } from "../src/attachments/store.js";
import { backupDue, checkRecipients, runBackup, type BackupOptions } from "../src/backup/backup.js";
import { CompanyPool, createDb } from "../src/db/client.js";
import { migrate } from "../src/db/migrate.js";
import { runHealthChecks } from "../src/jobs/system-health.js";

const url = process.env.TEST_DATABASE_URL;
const T0 = new Date("2026-12-03T00:30:00Z");
const day = (n: number) => new Date(T0.getTime() + n * 24 * 3600 * 1000);

describe("yedek zamanı", () => {
  // İstanbul UTC+3 (yaz saati yok).
  const localDay = (d: Date) => new Date(d.getTime() + 3 * 3600_000).toISOString().slice(0, 10);
  const localTime = (d: Date) => new Date(d.getTime() + 3 * 3600_000).toISOString().slice(11, 16);
  const due = (now: string, son_basarili: string | null, son_deneme: string | null = son_basarili) =>
    backupDue(new Date(now), { son_basarili: son_basarili ? new Date(son_basarili) : null, son_deneme: son_deneme ? new Date(son_deneme) : null }, "03:30", localDay, localTime);

  it("hiç yedek yoksa hemen alınır", () => {
    expect(due("2026-12-03T10:00:00Z", null)).toBe(true);
  });
  it("bugün alındıysa yarın 03:30'a kadar beklenir", () => {
    expect(due("2026-12-03T10:00:00Z", "2026-12-03T00:31:00Z")).toBe(false);
    expect(due("2026-12-04T00:29:00Z", "2026-12-03T00:31:00Z")).toBe(false); // 03:29 İstanbul
    expect(due("2026-12-04T00:30:00Z", "2026-12-03T00:31:00Z")).toBe(true);
  });
  it("son başarılı yedek 24 saatten eskiyse saatine bakılmaz", () => {
    expect(due("2026-12-04T12:00:00Z", "2026-12-03T11:00:00Z")).toBe(true);
  });
  it("başarısız denemeden sonra bir saat beklenir", () => {
    expect(due("2026-12-04T00:40:00Z", "2026-12-03T00:31:00Z", "2026-12-04T00:30:00Z")).toBe(false);
    expect(due("2026-12-04T01:31:00Z", "2026-12-03T00:31:00Z", "2026-12-04T00:30:00Z")).toBe(true);
  });
  it("geçersiz age açık anahtarı reddedilir", async () => {
    await expect(checkRecipients([])).rejects.toThrow();
    await expect(checkRecipients(["age1gecersiz"])).rejects.toThrow();
  });
});

describe.skipIf(!url)("günlük şifreli yedek", () => {
  let pool: pg.Pool;
  let identity: string;
  let dir: string;
  let storeDir: string;
  let store: FsStore;
  let o: BackupOptions;
  const ekA = `ekler/2026/12/${randomUUID()}.pdf.zst`;
  const ekB = `ekler/2026/12/${randomUUID()}.jpg`;

  const decrypt = async (file: string) => {
    const d = new Decrypter();
    d.addIdentity(identity);
    return Buffer.from(await d.decrypt(await readFile(file)));
  };

  beforeAll(async () => {
    const c = new pg.Client({ connectionString: url });
    await c.connect();
    await c.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await c.end();
    await migrate(url!, () => {});
    pool = new CompanyPool({ connectionString: url });
    await pool.query(`INSERT INTO employees (id, crm_personel_id, ad_soyad, eposta) VALUES ($1, 'CRM-1', 'Yedek Deneme', 'y@sirket.com')`, [randomUUID()]);
    identity = await generateIdentity();
    dir = await mkdtemp(join(tmpdir(), "gtts-yedek-"));
    storeDir = await mkdtemp(join(tmpdir(), "gtts-yedek-depo-"));
    store = new FsStore(storeDir);
    await store.put(ekA, Buffer.from("belge"));
    await store.put(ekB, Buffer.from("fotoğraf"));
    o = { dir, recipients: [await identityToRecipient(identity)], databaseUrl: url!, pgDump: process.env.TEST_PG_DUMP, store, keepDays: 14 };
  });

  afterAll(async () => {
    await pool?.end();
    for (const d of [dir, storeDir]) if (d) await rm(d, { recursive: true, force: true });
  });

  it("veritabanı dökümünü ve ekleri şifreler; sunucuda çözülemez", async () => {
    const r = await runBackup(o, T0);
    expect(r).toMatchObject({ db_dosyasi: "gtts-20261203T003000Z.dump.age", ek_sayisi: 2, ek_yeni: 2, ek_kaldirilan: 0 });
    const enc = await readFile(join(dir, "db", r.db_dosyasi));
    expect(enc.subarray(0, 21).toString()).toBe("age-encryption.org/v1");
    expect(enc.length).toBe(r.db_bayt);
    expect((await decrypt(join(dir, "db", r.db_dosyasi))).subarray(0, 5).toString()).toBe("PGDMP");
    expect((await decrypt(join(dir, "ekler", `${ekA}.age`))).toString()).toBe("belge");
    expect((await decrypt(join(dir, "ekler", `${ekB}.age`))).toString()).toBe("fotoğraf");
    const durum = JSON.parse(await readFile(join(dir, "durum.json"), "utf8"));
    expect(durum).toMatchObject({ zaman: T0.toISOString(), db_dosyasi: r.db_dosyasi, ek_sayisi: 2 });
    // Dosyalar yalnızca sahibine ve gruba (ofisin okuma hesabı) açık.
    expect((await stat(join(dir, "db", r.db_dosyasi))).mode & 0o007).toBe(0);
  });

  it("yalnızca yeni ekleri yazar; depodan kalkanı silinen/ altına taşır", async () => {
    await store.destroy(ekA);
    const ekC = `karantina/2026/12/${randomUUID()}.docx.zst`;
    await store.put(ekC, Buffer.from("şüpheli"));
    const before = (await stat(join(dir, "ekler", `${ekB}.age`))).mtimeMs;
    const r = await runBackup(o, day(1));
    expect(r).toMatchObject({ ek_sayisi: 2, ek_yeni: 1, ek_kaldirilan: 1, silinen_dump: 0 });
    expect((await stat(join(dir, "ekler", `${ekB}.age`))).mtimeMs).toBe(before);
    expect((await decrypt(join(dir, "silinen", "2026-12-04", `${ekA}.age`))).toString()).toBe("belge");
    await expect(stat(join(dir, "ekler", `${ekA}.age`))).rejects.toThrow();
  });

  it("saklama süresi geçen dökümleri ve silinen/ günlerini kaldırır, en yeniyi tutar", async () => {
    await writeFile(join(dir, "ekler", "ekler", "yarim.age.tmp"), "yarım");
    const r = await runBackup(o, day(20));
    expect(r.silinen_dump).toBe(2);
    expect(await readdir(join(dir, "db"))).toEqual(["gtts-20261223T003000Z.dump.age"]);
    expect(await readdir(join(dir, "silinen"))).toEqual([]);
    await expect(stat(join(dir, "ekler", "ekler", "yarim.age.tmp"))).rejects.toThrow();
    // Bütün dökümler süresi geçmiş olsa da en yenisi kalır.
    const keep1 = await runBackup({ ...o, keepDays: 1, store: null }, day(40));
    expect(keep1.silinen_dump).toBe(1);
    expect(await readdir(join(dir, "db"))).toEqual(["gtts-20270112T003000Z.dump.age"]);
  });

  it("pg_dump başarısızsa yarım dosya bırakmaz", async () => {
    const bad = { ...o, databaseUrl: url!.replace(/\/[^/]+$/, "/olmayan_veritabani"), store: null };
    await expect(runBackup(bad, day(41))).rejects.toThrow(/pg_dump/);
    expect((await readdir(join(dir, "db"))).filter((f) => f.includes("20270113"))).toEqual([]);
  });

  it("YEDEK alarmı: 26 saat başarılı yedek yoksa ya da son deneme başarısızsa açılır", async () => {
    const db = createDb(pool);
    const opts = (since: Date | null) => ({ quotaBytes: 1e12, backupExpectedSince: since });
    const at = (iso: string) => new Date(iso);
    await pool.query("DELETE FROM backup_runs; DELETE FROM system_alarms;");
    // Yedek beklenmiyorsa alarm yok; bekleniyorsa ilk yedek için 2 saat tanınır.
    expect((await runHealthChecks(db, opts(null), at("2026-12-03T12:00:00Z"))).acilan).toEqual([]);
    expect((await runHealthChecks(db, opts(at("2026-12-03T11:00:00Z")), at("2026-12-03T12:00:00Z"))).acilan).toEqual([]);
    expect((await runHealthChecks(db, opts(at("2026-12-03T09:00:00Z")), at("2026-12-03T12:00:00Z"))).acilan).toEqual([{ tur: "YEDEK", hedef: "gunluk" }]);
    await pool.query(`INSERT INTO backup_runs (baslangic, bitis, durum, db_dosyasi, db_bayt) VALUES ('2026-12-03T12:01:00Z', '2026-12-03T12:02:00Z', 'BASARILI', 'a', 1)`);
    expect((await runHealthChecks(db, opts(T0), at("2026-12-03T12:03:00Z"))).kapanan).toEqual([{ tur: "YEDEK", hedef: "gunluk" }]);
    expect((await runHealthChecks(db, opts(T0), at("2026-12-04T14:01:00Z"))).acilan).toEqual([]);
    expect((await runHealthChecks(db, opts(T0), at("2026-12-04T14:03:00Z"))).acilan).toEqual([{ tur: "YEDEK", hedef: "gunluk" }]);
    await pool.query(`INSERT INTO backup_runs (baslangic, bitis, durum, db_dosyasi, db_bayt) VALUES ('2026-12-04T14:04:00Z', '2026-12-04T14:05:00Z', 'BASARILI', 'b', 1)`);
    expect((await runHealthChecks(db, opts(T0), at("2026-12-04T14:06:00Z"))).kapanan).toEqual([{ tur: "YEDEK", hedef: "gunluk" }]);
    // Başarısız deneme hemen alarm verir; hata ayrıntıya yazılır.
    await pool.query(`INSERT INTO backup_runs (baslangic, bitis, durum, hata) VALUES ('2026-12-05T00:30:00Z', '2026-12-05T00:31:00Z', 'HATALI', 'disk dolu')`);
    expect((await runHealthChecks(db, opts(T0), at("2026-12-05T00:32:00Z"))).acilan).toEqual([{ tur: "YEDEK", hedef: "gunluk" }]);
    const { rows } = await pool.query(`SELECT ayrinti FROM system_alarms WHERE tur = 'YEDEK' AND bitis IS NULL`);
    expect(rows[0].ayrinti).toMatchObject({ son_durum: "HATALI", hata: "disk dolu", son_basarili: "2026-12-04T14:05:00.000Z" });
  });

  it.skipIf(!process.env.TEST_RESTORE_SCRIPT)("ofisteki aylık geri yükleme betiği yedeği geri yükler", { timeout: 300_000 }, async () => {
    await store.put(`ekler/2026/12/${randomUUID()}.png`, Buffer.from("png"));
    const r = await runBackup(o, day(50));
    const keyFile = join(dir, "..", `${randomUUID()}.key`);
    await writeFile(keyFile, `${identity}\n`, { mode: 0o600 });
    const script = resolve(import.meta.dirname, "../../deploy/ofis/yedek-dogrula.sh");
    const run = promisify(execFile);
    try {
      const ok = await run("sh", [script, dir, keyFile]);
      expect(ok.stdout).toContain(`Yedek: ${r.db_dosyasi}`);
      expect(ok.stdout).toContain("çalışan: 1");
      expect(ok.stdout).toContain("SONUÇ: BAŞARILI");
      // Yedekte dosyası olmayan ek kaydı: betik başarısız döner.
      const empId = (await pool.query(`SELECT id FROM employees LIMIT 1`)).rows[0].id;
      await pool.query(
        `INSERT INTO attachments (id, kayit_turu, kayit_id, employee_id, yukleyen, kaynak, dosya_adi, mime, boyut_bayt, sha256, depo_anahtari, kilit_bitis)
         VALUES ($1, 'GOREV', $1, $2, $2, 'CRM', 'x.pdf', 'application/pdf', 1, repeat('0', 64), 'ekler/2026/12/olmayan.pdf', now())`,
        [randomUUID(), empId],
      );
      await runBackup({ ...o, store: null }, day(51));
      await expect(run("sh", [script, dir, keyFile])).rejects.toMatchObject({ stdout: expect.stringContaining("yedekte olmayan: 1") });
    } finally {
      await rm(keyFile, { force: true });
    }
  });
});
