/**
 * SyncHUB in its own schema of a shared database (deploy/ekyp: EKYP's PostgreSQL). Uses a separate database so the
 * other integration tests' `public` is untouched. Skipped without TEST_DATABASE_URL.
 */
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { forSchema, migrate } from "../src/db/migrate.js";

const url = process.env.TEST_DATABASE_URL;

describe("forSchema", () => {
  it("rewrites only the places that name the schema", () => {
    const sql = "GRANT USAGE ON SCHEMA public TO a; SET search_path = public AS x; WHERE n.nspname = 'public'; -- public holiday";
    expect(forSchema(sql, "public")).toBe(sql);
    expect(forSchema(sql, "synchub")).toBe(
      "GRANT USAGE ON SCHEMA synchub TO a; SET search_path = synchub AS x; WHERE n.nspname = 'synchub'; -- public holiday",
    );
    expect(() => forSchema(sql, "x; DROP")).toThrow();
  });
});

describe.skipIf(!url)("shared database", () => {
  // Two full migrations on a busy machine (the whole suite runs in parallel).
  vi.setConfig({ hookTimeout: 60_000 });
  const shared = new URL(url ?? "postgres://x/x");
  shared.pathname = "/gtts_shared_schema_test";
  let admin: pg.Client;
  let db: pg.Client;

  beforeAll(async () => {
    admin = new pg.Client({ connectionString: url });
    await admin.connect();
    await admin.query("DROP DATABASE IF EXISTS gtts_shared_schema_test WITH (FORCE)");
    await admin.query("CREATE DATABASE gtts_shared_schema_test");
    db = new pg.Client({ connectionString: shared.href });
    await db.connect();
    // EKYP's own migration table has the same name: it must not be picked up or touched.
    await db.query("CREATE TABLE schema_migrations (version bigint PRIMARY KEY, dirty boolean NOT NULL)");
    await db.query("INSERT INTO schema_migrations VALUES (128, false)");
    await migrate(shared.href, () => {}, "synchub");
    await migrate(shared.href, () => {}, "synchub");
  });
  afterAll(async () => {
    await db?.end();
    await admin?.query("DROP DATABASE IF EXISTS gtts_shared_schema_test WITH (FORCE)");
    await admin?.end();
  });

  it("puts everything in its schema and leaves the other application's tables alone", async () => {
    const { rows } = await db.query(
      "SELECT n.nspname AS schema, count(*)::int AS n FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.relkind IN ('r','p','v') AND n.nspname IN ('public','synchub') GROUP BY 1 ORDER BY 1",
    );
    expect(rows[0]).toEqual({ schema: "public", n: 1 });
    expect(rows[1].n).toBeGreaterThan(50);
    expect((await db.query("SELECT version FROM public.schema_migrations")).rows).toEqual([{ version: "128" }]);
  });

  it("pins every function's search_path to its schema", async () => {
    const { rows } = await db.query(
      "SELECT p.proname, p.proconfig FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'synchub' AND p.prosecdef",
    );
    expect(rows.length).toBeGreaterThan(3);
    for (const r of rows) expect(r.proconfig, r.proname).toContain("search_path=synchub");
  });
});
