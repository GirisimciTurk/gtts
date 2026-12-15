/**
 * Günlük şifreli yedek (şartname v2 → Operasyon: "Veritabanının ve dosya deposunun günlük şifreli yedeği,
 * ofisteki bir cihaza alınır. Geri yükleme ayda bir test edilir.").
 *
 * Yedek, sunucudaki yedek klasörüne yazılır; ofisteki cihaz onu rsync ile çeker (deploy/ofis/yedek-cek.sh).
 * Her şey age ile ofisin açık anahtar(lar)ına şifrelenir: sunucuda çözme anahtarı yoktur, yedek klasörü
 * ya da ofisteki kopya ele geçse de okunamaz.
 *
 * Klasör düzeni:
 *   db/gtts-<UTC zaman>.dump.age     pg_dump özel biçim (sıkıştırılmış); son BACKUP_KEEP_DAYS gün tutulur
 *   ekler/<depo anahtarı>.age        ek deposunun aynası; nesneler bir kez yazıldığı için yalnızca yeniler eklenir
 *   silinen/<gün>/<depo anahtarı>.age depodan kalkan (imha edilen) eklerin kopyası; BACKUP_KEEP_DAYS gün sonra
 *                                     silinir. Bir hata depoyu boşaltırsa ekler bu süre içinde geri getirilebilir;
 *                                     imha edilen veri yedeklerde en fazla bu kadar kalır.
 *   durum.json                       son başarılı yedeğin özeti (ofisteki çekme betiği tazeliğini denetler)
 *
 * Her çalışma backup_runs tablosuna yazılır; sağlık işi 26 saat başarılı yedek yoksa ya da son yedek
 * başarısızsa YEDEK alarmı açar.
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { access, mkdir, readdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, relative, resolve, sep } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import { Encrypter } from "age-encryption";
import type { ListingStore } from "../attachments/store.js";

export interface BackupOptions {
  /** Yedek klasörü (konteynerde /yedek). */
  dir: string;
  /** age açık anahtarları (age1…); her dosya hepsine şifrelenir. */
  recipients: readonly string[];
  /** Tablo sahibi bağlantısı (satır güvenliğine takılmadan bütün veri). */
  databaseUrl: string;
  /** Only this schema is dumped (EKYP's shared database); undefined: the whole database. */
  schema?: string;
  /** pg_dump komutu (varsayılan PATH'teki pg_dump). */
  pgDump?: string;
  /** Ek deposu; null ise yalnızca veritabanı yedeklenir. */
  store: ListingStore | null;
  keepDays: number;
}

export interface BackupResult {
  db_dosyasi: string;
  db_bayt: number;
  db_sha256: string;
  ek_sayisi: number;
  ek_yeni: number;
  ek_kaldirilan: number;
  silinen_dump: number;
}

const DUMP_RE = /^gtts-(\d{8}T\d{6}Z)\.dump\.age$/;
const DAY_MS = 24 * 3600 * 1000;

/** age açık anahtarlarını denetler (geçersizse açılışta hata verilsin). */
export async function checkRecipients(recipients: readonly string[]): Promise<void> {
  if (recipients.length === 0) throw new Error("en az bir age açık anahtarı (age1…) gerekli");
  const e = new Encrypter();
  for (const r of recipients) e.addRecipient(r);
  await e.encrypt("deneme");
}

function encrypter(recipients: readonly string[]): Encrypter {
  const e = new Encrypter();
  for (const r of recipients) e.addRecipient(r);
  return e;
}

function stamp(d: Date): string {
  return d.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
}

function stampToDate(s: string): Date {
  return new Date(`${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}T${s.slice(9, 11)}:${s.slice(11, 13)}:${s.slice(13, 15)}Z`);
}

/** Klasör içinde kalan yol (depo anahtarı ../ ile dışarı çıkamaz). */
function inside(root: string, rel: string): string {
  const p = resolve(root, rel);
  if (!p.startsWith(resolve(root) + sep)) throw new Error(`geçersiz depo anahtarı: ${rel}`);
  return p;
}

async function exists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

async function* files(root: string): AsyncIterable<string> {
  let entries;
  try {
    entries = await readdir(root, { recursive: true, withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
    throw err;
  }
  for (const e of entries) if (e.isFile()) yield resolve(e.parentPath, e.name);
}

/** pg_dump çıktısını şifreleyerek dosyaya yazar. Bağlantı bilgisi komut satırına değil ortama verilir. */
async function dumpDatabase(o: BackupOptions, out: string): Promise<{ bayt: number; sha256: string }> {
  const u = new URL(o.databaseUrl);
  const env = {
    ...process.env,
    PGHOST: u.hostname,
    PGPORT: u.port || "5432",
    PGUSER: decodeURIComponent(u.username),
    PGPASSWORD: decodeURIComponent(u.password),
    PGDATABASE: decodeURIComponent(u.pathname.slice(1)),
  };
  const child = spawn(o.pgDump ?? "pg_dump", ["--format=custom", "--no-password", ...(o.schema ? [`--schema=${o.schema}`] : [])], { env, stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (d: string) => {
    if (stderr.length < 4000) stderr += d;
  });
  const exited = new Promise<number | null>((res, rej) => {
    child.once("error", rej);
    child.once("close", (code) => res(code));
  });

  const hash = createHash("sha256");
  let bayt = 0;
  const tap = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      hash.update(chunk);
      bayt += chunk.length;
      cb(null, chunk);
    },
  });
  try {
    const plain = Readable.toWeb(child.stdout) as unknown as ReadableStream<Uint8Array>;
    const enc = await encrypter(o.recipients).encrypt(plain);
    const [code] = await Promise.all([
      exited,
      pipeline(Readable.fromWeb(enc as unknown as WebReadableStream<Uint8Array>), tap, createWriteStream(out, { mode: 0o640 })),
    ]);
    if (code !== 0) throw new Error(`pg_dump ${code} koduyla çıktı: ${stderr.trim().slice(0, 1000)}`);
  } catch (err) {
    child.kill();
    await rm(out, { force: true });
    if (stderr && !String(err).includes("pg_dump")) throw new Error(`${String(err)} (pg_dump: ${stderr.trim().slice(0, 1000)})`);
    throw err;
  }
  return { bayt, sha256: hash.digest("hex") };
}

/** Ek deposunun şifreli aynası: yeni nesneleri ekler, depodan kalkanları silinen/<gün>/ altına taşır. */
async function mirrorAttachments(o: BackupOptions, store: ListingStore, now: Date) {
  const root = resolve(o.dir, "ekler");
  const keys = new Set<string>();
  let yeni = 0;
  for await (const key of store.list()) {
    keys.add(key);
    const p = inside(root, `${key}.age`);
    if (await exists(p)) continue;
    const body = await encrypter(o.recipients).encrypt(new Uint8Array(await store.get(key)));
    await mkdir(dirname(p), { recursive: true });
    await writeFile(`${p}.tmp`, body, { mode: 0o640 });
    await rename(`${p}.tmp`, p);
    yeni++;
  }
  // Liste eksiksiz alındıktan sonra: depoda olmayanlar silinen/ altına (yarım kalan .tmp'ler silinir).
  const gun = now.toISOString().slice(0, 10);
  let kaldirilan = 0;
  for await (const f of files(root)) {
    if (f.endsWith(".tmp")) {
      await rm(f, { force: true });
      continue;
    }
    const key = relative(root, f).split(sep).join("/").replace(/\.age$/, "");
    if (keys.has(key)) continue;
    const to = inside(resolve(o.dir, "silinen", gun), `${key}.age`);
    await mkdir(dirname(to), { recursive: true });
    await rename(f, to);
    kaldirilan++;
  }
  return { ek_sayisi: keys.size, ek_yeni: yeni, ek_kaldirilan: kaldirilan };
}

/** Süresi geçen dökümleri (en yenisi hariç) ve silinen/ günlerini kaldırır. */
async function prune(o: BackupOptions, now: Date, keep: string): Promise<number> {
  const limit = now.getTime() - o.keepDays * DAY_MS;
  let silinen = 0;
  for (const name of await readdir(resolve(o.dir, "db"))) {
    const m = DUMP_RE.exec(name);
    if (!m || name === keep) continue;
    if (stampToDate(m[1]!).getTime() < limit) {
      await rm(resolve(o.dir, "db", name), { force: true });
      silinen++;
    }
  }
  const sil = resolve(o.dir, "silinen");
  for (const day of (await exists(sil)) ? await readdir(sil) : []) {
    if (/^\d{4}-\d{2}-\d{2}$/.test(day) && new Date(`${day}T00:00:00Z`).getTime() < limit) {
      await rm(resolve(sil, day), { recursive: true, force: true });
    }
  }
  return silinen;
}

export async function runBackup(o: BackupOptions, now: Date): Promise<BackupResult> {
  const db = resolve(o.dir, "db");
  for (const d of ["db", "ekler", "silinen"]) await mkdir(resolve(o.dir, d), { recursive: true });
  const name = `gtts-${stamp(now)}.dump.age`;
  const tmp = resolve(db, `.${name}.tmp`);
  const dump = await dumpDatabase(o, tmp);
  await rename(tmp, resolve(db, name));

  const ekler = o.store ? await mirrorAttachments(o, o.store, now) : { ek_sayisi: 0, ek_yeni: 0, ek_kaldirilan: 0 };
  const silinen_dump = await prune(o, now, name);
  const result: BackupResult = { db_dosyasi: name, db_bayt: dump.bayt, db_sha256: dump.sha256, ...ekler, silinen_dump };
  await writeFile(
    resolve(o.dir, "durum.json.tmp"),
    `${JSON.stringify({ zaman: now.toISOString(), alicilar: o.recipients, ...result }, null, 2)}\n`,
    { mode: 0o640 },
  );
  await rename(resolve(o.dir, "durum.json.tmp"), resolve(o.dir, "durum.json"));
  return result;
}

/**
 * Yedek zamanı geldi mi: bugün (yerel) BACKUP_TIME geçtiyse ve bugün başarılı yedek yoksa, ya da son başarılı
 * yedek 24 saatten eskiyse (yeni kurulum, uzun kesinti). Başarısız denemeden sonra bir saat beklenir.
 */
export function backupDue(
  now: Date,
  last: { son_basarili: Date | null; son_deneme: Date | null },
  time: string,
  localDay: (d: Date) => string,
  localTime: (d: Date) => string,
): boolean {
  if (last.son_deneme && now.getTime() - last.son_deneme.getTime() < 3600_000) return false;
  if (!last.son_basarili || now.getTime() - last.son_basarili.getTime() >= DAY_MS) return true;
  return localDay(last.son_basarili) < localDay(now) && localTime(now) >= time;
}
