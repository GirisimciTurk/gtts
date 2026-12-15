/**
 * Günlük şifreli yedek servisi (bkz. src/backup/backup.ts, README → Yedekleme). Compose'da `backup`
 * servisi olarak sürekli çalışır: her gün BACKUP_TIME'da (İstanbul saati), son başarılı yedek 24 saatten
 * eskiyse açılışta hemen yedek alır; başarısız olursa saatte bir yeniden dener.
 *   BACKUP_DATABASE_URL=postgres://gtts_owner:…@postgres:5432/gtts   (tablo sahibi: bütün satırlar)
 *   BACKUP_SCHEMA=synchub   yalnızca bu şema (EKYP'nin ortak veritabanında; boşsa bütün veritabanı)
 *   BACKUP_DIR=/yedek
 *   BACKUP_AGE_RECIPIENTS=age1…[,age1…]   ofisteki yedek anahtarının açık anahtarı (gizli anahtar sunucuya konmaz)
 *   BACKUP_KEEP_DAYS=14  BACKUP_TIME=03:30
 *   ATTACHMENT_STORE=s3 S3_ENDPOINT=… S3_BUCKET=… S3_ACCESS_KEY_FILE=… S3_SECRET_KEY_FILE=…  (okuma yetkisi yeter)
 *   (ya da ATTACHMENT_STORE=fs ATTACHMENT_DIR=…; ATTACHMENT_STORE=yok: yalnızca veritabanı)
 *   node server/dist/tools/backup.js [--simdi]
 * --simdi: bir kez yedek alır ve çıkar.
 */
import { readFile } from "node:fs/promises";
import { createPool } from "../db/client.js";
import { FsStore, S3Store, type ListingStore } from "../attachments/store.js";
import { backupDue, checkRecipients, runBackup, type BackupOptions } from "../backup/backup.js";
import { localParts } from "../compute/tz.js";

const TZ = "Europe/Istanbul";
const need = (k: string) => {
  const v = process.env[k];
  if (!v) throw new Error(`${k} tanımlı değil`);
  return v;
};
const secret = async (k: string) => (await readFile(need(k), "utf8")).trim();

const time = process.env.BACKUP_TIME ?? "03:30";
if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) throw new Error("BACKUP_TIME SS:DD biçiminde olmalı");
const keepDays = Number(process.env.BACKUP_KEEP_DAYS ?? 14);
if (!Number.isInteger(keepDays) || keepDays < 1) throw new Error("BACKUP_KEEP_DAYS pozitif tam sayı olmalı");
const recipients = need("BACKUP_AGE_RECIPIENTS").split(",").map((s) => s.trim()).filter(Boolean);
await checkRecipients(recipients);

const kind = process.env.ATTACHMENT_STORE ?? "s3";
let store: ListingStore | null = null;
if (kind === "fs") store = new FsStore(need("ATTACHMENT_DIR"));
else if (kind === "s3")
  store = new S3Store({
    endpoint: need("S3_ENDPOINT"),
    region: process.env.S3_REGION ?? "us-east-1",
    bucket: need("S3_BUCKET"),
    accessKeyId: await secret("S3_ACCESS_KEY_FILE"),
    secretAccessKey: await secret("S3_SECRET_KEY_FILE"),
  });
else if (kind !== "yok") throw new Error("ATTACHMENT_STORE s3, fs ya da yok olmalı");

const options: BackupOptions = {
  dir: need("BACKUP_DIR"),
  recipients,
  databaseUrl: need("BACKUP_DATABASE_URL"),
  pgDump: process.env.PG_DUMP,
  schema: process.env.BACKUP_SCHEMA || undefined,
  store,
  keepDays,
};
const pool = createPool(options.databaseUrl);
// Yedek dosyaları ofisteki cihazın okuma hesabına grup izniyle açık, başkalarına kapalı.
process.umask(0o027);

const pad = (n: number) => String(n).padStart(2, "0");
const localDay = (d: Date) => {
  const p = localParts(d, TZ);
  return `${p.year}-${pad(p.month)}-${pad(p.day)}`;
};
const localTime = (d: Date) => {
  const p = localParts(d, TZ);
  return `${pad(p.hour)}:${pad(p.minute)}`;
};

async function once(): Promise<boolean> {
  const baslangic = new Date();
  try {
    const r = await runBackup(options, baslangic);
    await pool.query(
      `INSERT INTO backup_runs (baslangic, bitis, durum, db_dosyasi, db_bayt, ek_sayisi, ek_yeni, ek_kaldirilan)
       VALUES ($1, now(), 'BASARILI', $2, $3, $4, $5, $6)`,
      [baslangic, r.db_dosyasi, r.db_bayt, r.ek_sayisi, r.ek_yeni, r.ek_kaldirilan],
    );
    console.log(
      `yedek alındı: ${r.db_dosyasi} (${r.db_bayt} bayt), ${r.ek_sayisi} ek (${r.ek_yeni} yeni, ${r.ek_kaldirilan} kaldırıldı), ${r.silinen_dump} eski döküm silindi`,
    );
    return true;
  } catch (err) {
    const hata = (err instanceof Error ? err.message : String(err)).slice(0, 2000);
    console.error(`yedek alınamadı: ${hata}`);
    await pool
      .query(`INSERT INTO backup_runs (baslangic, bitis, durum, hata) VALUES ($1, now(), 'HATALI', $2)`, [baslangic, hata])
      .catch((e: unknown) => console.error(`yedek sonucu kaydedilemedi: ${String(e)}`));
    return false;
  } finally {
    await pool.query(`DELETE FROM backup_runs WHERE bitis < now() - interval '1 year'`).catch(() => {});
  }
}

if (process.argv.includes("--simdi")) {
  const ok = await once();
  await pool.end();
  process.exitCode = ok ? 0 : 1;
} else {
  console.log(`yedek servisi başladı: her gün ${time} (${TZ}), ${keepDays} gün saklama, ${recipients.length} alıcı, ek deposu: ${kind}`);
  let stopping = false;
  for (const sig of ["SIGTERM", "SIGINT"] as const) process.once(sig, () => (stopping = true));
  while (!stopping) {
    try {
      const { rows } = await pool.query<{ son_basarili: Date | null; son_deneme: Date | null }>(
        `SELECT max(bitis) FILTER (WHERE durum = 'BASARILI') AS son_basarili, max(baslangic) AS son_deneme FROM backup_runs`,
      );
      if (backupDue(new Date(), rows[0]!, time, localDay, localTime)) await once();
    } catch (err) {
      console.error(`yedek durumu okunamadı: ${String(err)}`);
    }
    for (let i = 0; i < 60 && !stopping; i++) await new Promise((r) => setTimeout(r, 1000));
  }
  await pool.end();
}
