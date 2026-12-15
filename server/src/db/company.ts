/**
 * Company scope of the running code. SyncHUB serves several companies from one database; every table carries
 * `sirket_id` and row level security only shows the rows of the company set on the connection
 * (migrations/0061_sirketler.sql). This module holds that company for the current request or job; the pool
 * (client.ts) puts it on each connection it hands out, so no query has to mention it.
 *
 * A request starts without a company and sees nothing until authentication decides it (user token, device
 * certificate, API key). Code outside any scope uses the home company in tests and command line tools; the server
 * process turns that off (requireExplicitCompany), so there a forgotten scope finds no rows instead of someone's.
 */
import { AsyncLocalStorage } from "node:async_hooks";

/** The company that existed before SyncHUB served several (same constant as in the migration). */
export const HOME_COMPANY = "00000000-0000-4000-8000-000000000001";

export interface CompanyScope {
  company: string | null;
}

const storage = new AsyncLocalStorage<CompanyScope>();
let fallback: string | null = HOME_COMPANY;

/** From now on code outside a scope has no company (the server process calls this at start). */
export function requireExplicitCompany(explicit = true): void {
  fallback = explicit ? null : HOME_COMPANY;
}

export function currentCompany(): string | null {
  const scope = storage.getStore();
  return scope ? scope.company : fallback;
}

/** Decides the company of the current scope (authentication). Outside a scope it is a programming error. */
export function setCompany(company: string): void {
  const scope = storage.getStore();
  if (!scope) throw new Error("şirket kapsamı yok");
  scope.company = company;
}

/**
 * Runs `fn` for one company. It is awaited inside the scope on purpose: Drizzle queries start only when awaited, and
 * one returned to the caller would otherwise run without a company.
 */
export function runInCompany<T>(company: string | null, fn: () => T | Promise<T>): Promise<T> {
  return storage.run({ company }, async () => await fn());
}

/** Runs `fn` in an existing scope object: a request's scope is restored after its body has been read (app.ts). */
export function runInScope<T>(scope: CompanyScope, fn: () => T): T {
  return storage.run(scope, fn);
}
