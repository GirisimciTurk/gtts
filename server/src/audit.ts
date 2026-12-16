/** Denetim kaydı (audit_log). Şartname v2 → Güvenlik → Denetim kaydı. */
import { sql } from "drizzle-orm";

/** The EKYP management acting inside a team (src/teams.ts); not an employee of it. */
export const PLATFORM_ACTOR = "00000000-0000-4000-8000-00000000e4b0";
export const PLATFORM_ACTOR_NAME = "EKYP yönetimi";

interface Executor {
  execute: (q: ReturnType<typeof sql>) => Promise<unknown>;
}

export async function audit(db: Executor, yapan: string, islem: string, hedef: string, ayrinti: unknown): Promise<void> {
  await db.execute(sql`INSERT INTO audit_log (yapan, islem, hedef, ayrinti) VALUES (${yapan}, ${islem}, ${hedef}, ${JSON.stringify(ayrinti)}::jsonb)`);
}
