/**
 * Basit migration çalıştırıcısı: `server/migrations/*.sql` dosyalarını ad sırasıyla,
 * her birini kendi işleminde uygular ve `schema_migrations` tablosuna yazar.
 * Uygulanmış bir dosya değiştirilirse (özet farklıysa) durur.
 *
 * DB_SCHEMA: schema the tables live in (default public). On the EKYP server SyncHUB shares EKYP's database in
 * its own schema (deploy/ekyp). The files are written for `public`; the few places that name the schema are
 * rewritten while running. The stored digest is always of the file itself, so both layouts accept each other.
 */
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import pg from "pg";

const MIGRATIONS_DIR = fileURLToPath(new URL("../../migrations/", import.meta.url));

/** Points a migration written for `public` at another schema. */
export function forSchema(sql: string, schema: string): string {
  if (!/^[a-z_][a-z0-9_]*$/.test(schema)) throw new Error(`Geçersiz şema adı: ${schema}`);
  if (schema === "public") return sql;
  return sql
    .replace(/\bSCHEMA public\b/g, `SCHEMA ${schema}`)
    .replace(/\bsearch_path = public\b/g, `search_path = ${schema}`)
    .replace(/\bnspname = 'public'/g, `nspname = '${schema}'`);
}

export async function migrate(
  connectionString: string,
  log: (msg: string) => void = console.log,
  schema = process.env.DB_SCHEMA || "public",
) {
  const client = new pg.Client({ connectionString });
  await client.connect();
  try {
    if (schema !== "public") {
      // Extensions are shared by the whole database and stay in public.
      forSchema("", schema);
      await client.query("CREATE EXTENSION IF NOT EXISTS btree_gist SCHEMA public");
      // Looked up first: CREATE SCHEMA IF NOT EXISTS needs CREATE on the database even when the schema exists,
      // and the owner of SyncHUB's schema has no such right in EKYP's database.
      const found = await client.query("SELECT 1 FROM pg_namespace WHERE nspname = $1", [schema]);
      if (found.rowCount === 0) await client.query(`CREATE SCHEMA ${schema}`);
      await client.query(`SET search_path = ${schema}, public`);
    }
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
        await client.query(forSchema(body, schema));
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
