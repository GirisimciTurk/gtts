/** Denetim kaydı (audit_log). Şartname v2 → Güvenlik → Denetim kaydı. */
import { sql } from "drizzle-orm";

interface Executor {
  execute: (q: ReturnType<typeof sql>) => Promise<unknown>;
}

export async function audit(db: Executor, yapan: string, islem: string, hedef: string, ayrinti: unknown): Promise<void> {
  await db.execute(sql`INSERT INTO audit_log (yapan, islem, hedef, ayrinti) VALUES (${yapan}, ${islem}, ${hedef}, ${JSON.stringify(ayrinti)}::jsonb)`);
}
