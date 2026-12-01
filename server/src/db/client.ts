import pg from "pg";
import type { SQL } from "drizzle-orm";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { PgDialect } from "drizzle-orm/pg-core";
import * as schema from "./schema.js";

export type Db = NodePgDatabase<typeof schema> & { $client: pg.Pool };

export function createPool(connectionString: string): pg.Pool {
  // Pilot sunucusu 4 GB RAM: bağlantı sayısını düşük tut.
  return new pg.Pool({ connectionString, max: 10 });
}

export function createDb(pool: pg.Pool): Db {
  return drizzle(pool, { schema });
}

const dialect = new PgDialect();

/**
 * Ham SQL okuması. `db.execute` Drizzle'ın tip ayarlarıyla zaman damgalarını metin döndürür;
 * bu yardımcı sorguyu doğrudan havuzda çalıştırır, böylece pg'nin dönüşümleri geçerli olur
 * (timestamptz → Date, smallint[] → number[]).
 */
export async function queryRows<T>(db: Db, query: SQL): Promise<T[]> {
  const { sql: text, params } = dialect.sqlToQuery(query);
  const res = await db.$client.query(text, params);
  return res.rows as T[];
}

export interface ViewerContext {
  employeeId: string;
  ik: boolean;
}

/**
 * CRM kullanıcısı adına sorgu: tek bir işlem içinde `gtts_kullanici` rolüne geçer ve izleyeni
 * bildirir; satır düzeyi güvenlik (migrations/0009_rls.sql) yalnızca izleyenin görebileceği
 * satırları döndürür. Verilen `db` bu işleme bağlıdır; hesaplama kodu değişmeden kullanılabilir.
 * Bu bağlamda yalnızca okuma yapılır.
 */
export async function withViewer<T>(db: Db, viewer: ViewerContext, fn: (scoped: Db) => Promise<T>): Promise<T> {
  const client = await db.$client.connect();
  try {
    await client.query("BEGIN READ ONLY");
    await client.query("SET LOCAL ROLE gtts_kullanici");
    await client.query("SELECT set_config('gtts.kullanici', $1, true), set_config('gtts.ik', $2, true)", [
      viewer.employeeId,
      viewer.ik ? "true" : "false",
    ]);
    const scoped = drizzle(client, { schema }) as unknown as Db;
    const result = await fn(scoped);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}
