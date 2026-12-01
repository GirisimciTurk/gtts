/**
 * Basit migration çalıştırıcısı: `server/migrations/*.sql` dosyalarını ad sırasıyla,
 * her birini kendi işleminde uygular ve `schema_migrations` tablosuna yazar.
 * Uygulanmış bir dosya değiştirilirse (özet farklıysa) durur.
 */
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import pg from "pg";

const MIGRATIONS_DIR = fileURLToPath(new URL("../../migrations/", import.meta.url));

export async function migrate(connectionString: string, log: (msg: string) => void = console.log) {
  const client = new pg.Client({ connectionString });
  await client.connect();
  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        ad          text PRIMARY KEY,
        ozet        char(64) NOT NULL,
        uygulandi   timestamptz NOT NULL DEFAULT now()
      )`);
    const applied = new Map<string, string>(
      (await client.query<{ ad: string; ozet: string }>("SELECT ad, ozet FROM schema_migrations")).rows.map(
        (r) => [r.ad, r.ozet],
      ),
    );
    const files = (await readdir(MIGRATIONS_DIR)).filter((f) => f.endsWith(".sql")).sort();

    for (const file of files) {
      const body = await readFile(path.join(MIGRATIONS_DIR, file), "utf8");
      const digest = createHash("sha256").update(body).digest("hex");
      const known = applied.get(file);
      if (known) {
        if (known !== digest) {
          throw new Error(`${file} uygulandıktan sonra değiştirilmiş; yeni bir migration dosyası ekleyin.`);
        }
        continue;
      }
      await client.query("BEGIN");
      try {
        await client.query(body);
        await client.query("INSERT INTO schema_migrations (ad, ozet) VALUES ($1, $2)", [file, digest]);
        await client.query("COMMIT");
        log(`uygulandı: ${file}`);
      } catch (err) {
        await client.query("ROLLBACK");
        throw new Error(`${file} uygulanamadı: ${(err as Error).message}`, { cause: err });
      }
    }
  } finally {
    await client.end();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const url = process.env.MIGRATION_DATABASE_URL ?? process.env.DATABASE_URL;
  if (!url) {
    console.error("MIGRATION_DATABASE_URL ya da DATABASE_URL tanımlı olmalı.");
    process.exit(1);
  }
  migrate(url).catch((err: unknown) => {
    console.error((err as Error).message);
    process.exit(1);
  });
}
