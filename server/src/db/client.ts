import pg from "pg";
import type { SQL } from "drizzle-orm";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { PgDialect } from "drizzle-orm/pg-core";
import * as schema from "./schema.js";

export type Db = NodePgDatabase<typeof schema> & { $client: pg.Pool };

export function createPool(connectionString: string): pg.Pool {
  // Pilot sunucusu 4 GB RAM: bağlantı sayısını düşük tut.
  // Bağlantı 15 sn'de alınamazsa istek hata verir: bir kilitlenme bütün sunucuyu sonsuza dek bekletmesin.
  return new pg.Pool({ connectionString, max: 10, connectionTimeoutMillis: 15_000 });
}

export function createDb(pool: pg.Pool): Db {
  return drizzle(pool, { schema });
}

const dialect = new PgDialect();

/** Havuz ya da işlem: işlem içinden çağrılan yardımcılar işlemin bağlantısını kullanmalı. */
export type Exec = Pick<Db, "execute">;

/**
 * `execute` ile okuma: işlemde de çalışır (queryRows havuzdan ayrı bağlantı alır). Kilit tutan bir işlemin içinden
 * havuzdan okumak, havuz dolunca kilidi bekleyenlerle birbirini sonsuza dek bekler. Zaman damgaları metin döner.
 */
export async function rowsOf<T>(x: Exec, query: SQL): Promise<T[]> {
  return (await x.execute(query)).rows as T[];
}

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
    const scoped = drizzle(serialized(client), { schema }) as unknown as Db;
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

/**
 * Tek bağlantıda sorguları sıraya koyar. Hesaplama kodu bağımsız sorguları `Promise.all` ile gönderir:
 * havuzda bunlar ayrı bağlantılarda paralel çalışır; izleyen bağlamındaki tek bağlantıda ise pg aynı
 * anda gelen sorguları kabul etmez (pg 8'de uyarı, pg 9'da hata). Sonuç ve hata davranışı değişmez.
 */
function serialized(client: pg.PoolClient): pg.PoolClient {
  let tail: Promise<unknown> = Promise.resolve();
  const query = (...args: unknown[]) => {
    const run = tail.then(() => (client.query as (...a: unknown[]) => Promise<unknown>).apply(client, args));
    tail = run.catch(() => {});
    return run;
  };
  return new Proxy(client, { get: (target, prop) => (prop === "query" ? query : Reflect.get(target, prop, target)) });
}
