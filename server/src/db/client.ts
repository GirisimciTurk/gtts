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
