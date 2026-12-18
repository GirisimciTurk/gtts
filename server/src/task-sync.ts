/**
 * Two-way task sync with verimx7 (Vikunja) through the EKYP backend, SyncHUB side.
 *
 * Inbound (POST /hooks/ekyp/gorev, routes/ekyp.ts): EKYP sends the final state of a verimx7 task. Each assignee that is
 * an active employee of a company gets one task row there (a "copy", keyed by sirket_id + harici_id + atanan_id); the
 * verimx7 project becomes a SyncHUB project under the company's top unit. A person no longer among the assignees, or a
 * deleted task, has the copy cancelled and taken off today's plan. These writes run with `gtts.esitleme = 'ekyp'` so the
 * outbound triggers (migrations/0065_gorev_esitleme.sql) do not send them back.
 *
 * Outbound: the triggers queue events in task_sync_outbox; jobs/task-sync.ts sends them.
 */
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import type { EkypTaskHookRequest } from "@gtts/api";
import { queryRows, rowsOf, type Db } from "./db/client.js";
import { businessDayOf } from "./compute/tz.js";
import { stopTimer } from "./daily-work.js";
import { notifyAssigned } from "./routes/tasks.js";

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
type Exec = Pick<Db, "execute">;

/** Earliest due date taken as real: verimx7 sends 0001-01-01 for "none". */
const NO_DUE_BEFORE = Date.UTC(1971, 0, 1);

interface CopyRow {
  id: string;
  atanan_id: string;
  durum: "ACIK" | "TAMAMLANDI" | "IPTAL";
  harici_degisiklik: string | null;
}

export interface TaskHookResult {
  durum: "ISLENDI" | "YINELENEN" | "ESKI";
  islenen: number;
}

/** Companies to apply an event in: where an assignee works, and where copies of the task already are. */
export async function taskHookCompanies(db: Db, body: EkypTaskHookRequest): Promise<string[]> {
  const emails = [...new Set(body.gorev.atananlar.map((e) => e.toLowerCase()))];
  return (
    await queryRows<{ sirket: string }>(db, sql`
      SELECT gtts_eposta_sirketleri(${sql.param(emails)}::text[]) AS sirket
      UNION SELECT gtts_gorev_sirketleri(${body.gorev.harici_id})`)
  ).map((r) => r.sirket);
}

/** The SyncHUB project of a verimx7 project in the current company (created under the top unit when missing). */
async function upsertProject(tx: Exec, proje: { harici_id: string; ad: string }): Promise<string | null> {
  const ad = proje.ad.slice(0, 200);
  const [linked] = await rowsOf<{ id: string; ad: string; unit_id: string; aktif: boolean }>(
    tx, sql`SELECT id, ad, unit_id, aktif FROM projects WHERE harici_id = ${proje.harici_id}`);
  if (linked) {
    // Renamed in verimx7: follow it, unless the unit already has another project with that name.
    if (linked.ad !== ad || !linked.aktif) {
      await tx.execute(sql`
        UPDATE projects SET ad = CASE WHEN EXISTS (
                 SELECT 1 FROM projects o WHERE o.unit_id = ${linked.unit_id} AND lower(o.ad) = lower(${ad}) AND o.id <> ${linked.id}
               ) THEN ad ELSE ${ad} END,
               aktif = true
        WHERE id = ${linked.id}`);
    }
    return linked.id;
  }
  const [root] = await rowsOf<{ id: string }>(tx, sql`
    SELECT id FROM org_units WHERE ust_birim_id IS NULL AND tur = 'SIRKET' ORDER BY id LIMIT 1`);
  if (!root) return null;
  // A project with the same name and no link yet is the same project.
  const [same] = await rowsOf<{ id: string }>(tx, sql`
    UPDATE projects SET harici_id = ${proje.harici_id}, aktif = true
    WHERE id = (SELECT id FROM projects WHERE unit_id = ${root.id} AND lower(ad) = lower(${ad}) AND harici_id IS NULL LIMIT 1)
    RETURNING id`);
  if (same) return same.id;
  // Two verimx7 projects (of different groups) may share a name: the second one gets its id in the name.
  for (const name of [ad, `${ad.slice(0, 170)} (${proje.harici_id.slice(0, 28)})`]) {
    const id = randomUUID();
    const r = await tx.execute(sql`
      INSERT INTO projects (id, ad, unit_id, harici_id) VALUES (${id}, ${name}, ${root.id}, ${proje.harici_id})
      ON CONFLICT (unit_id, lower(ad)) DO NOTHING`);
    if (r.rowCount) return id;
  }
  return null;
}

/** Cancels a copy: IPTAL, off today's (open) plan unless marked done there, the timer stops if it runs on it. */
async function cancelCopy(tx: Exec, copy: CopyRow, now: Date): Promise<void> {
  await tx.execute(sql`UPDATE tasks SET durum = 'IPTAL' WHERE id = ${copy.id}`);
  const [e] = await rowsOf<{ saat_dilimi: string }>(tx, sql`SELECT saat_dilimi FROM employees WHERE id = ${copy.atanan_id}`);
  if (!e) return;
  const person = { id: copy.atanan_id, saatDilimi: e.saat_dilimi };
  const bugun = businessDayOf(now, e.saat_dilimi);
  await tx.execute(sql`
    DELETE FROM daily_plan_items i USING daily_plans p
    WHERE i.plan_id = p.id AND p.employee_id = ${copy.atanan_id} AND p.is_gunu = ${bugun}::date AND NOT p.onaylandi
      AND i.task_id = ${copy.id} AND i.durum IS DISTINCT FROM 'TAMAMLANDI'`);
  await stopTimer(tx, person, now, null, copy.id);
}

/** Applies one event in the current company (inside its transaction). */
export async function applyTaskHook(tx: Tx, body: EkypTaskHookRequest, now: Date): Promise<TaskHookResult> {
  const g = body.gorev;
  // Writes of this transaction are verimx7's own: the outbound triggers skip them.
  await tx.execute(sql`SELECT set_config('gtts.esitleme', 'ekyp', true)`);
  const fresh = await tx.execute(sql`INSERT INTO ekyp_hook_events (olay_id) VALUES (${body.olay_id}) ON CONFLICT DO NOTHING`);
  if (!fresh.rowCount) return { durum: "YINELENEN", islenen: 0 };
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`ekyp-gorev:${g.harici_id}`}))`);

  const degisiklik = new Date(body.degisiklik_zamani);
  const copies = await rowsOf<CopyRow>(tx, sql`
    SELECT id, atanan_id, durum, harici_degisiklik FROM tasks WHERE harici_id = ${g.harici_id} FOR UPDATE`);
  if (copies.some((c) => c.harici_degisiklik && new Date(c.harici_degisiklik).getTime() > degisiklik.getTime())) {
    return { durum: "ESKI", islenen: 0 };
  }

  const silindi = g.durum === "SILINDI";
  const emails = [...new Set(g.atananlar.map((e) => e.toLowerCase()))];
  const people = silindi
    ? []
    : await rowsOf<{ id: string }>(tx, sql`
        SELECT DISTINCT ON (lower(eposta)) id FROM employees
        WHERE aktif AND lower(eposta) = ANY(${sql.param(emails)}::text[]) ORDER BY lower(eposta), id`);
  const [creator] = g.olusturan
    ? await rowsOf<{ id: string }>(tx, sql`
        SELECT id FROM employees WHERE aktif AND lower(eposta) = ${g.olusturan.toLowerCase()} ORDER BY id LIMIT 1`)
    : [];
  const proje = g.proje && (people.length || copies.length) ? await upsertProject(tx, g.proje) : null;
  const sonTarih = g.son_tarih && new Date(g.son_tarih).getTime() >= NO_DUE_BEFORE ? new Date(g.son_tarih).toISOString() : null;
  const baslik = g.baslik.slice(0, 250);
  const at = degisiklik.toISOString();
  let islenen = 0;

  for (const { id: atanan } of people) {
    const olusturan = creator?.id ?? atanan;
    const copy = copies.find((c) => c.atanan_id === atanan);
    if (copy) {
      // TAMAMLANDI closes an open copy; ACIK reopens a completed one; a cancelled copy stays cancelled.
      const durum = g.durum === "TAMAMLANDI" && copy.durum === "ACIK" ? "TAMAMLANDI" : g.durum === "ACIK" && copy.durum === "TAMAMLANDI" ? "ACIK" : copy.durum;
      const r = await tx.execute(sql`
        UPDATE tasks SET baslik = ${baslik}, son_tarih = ${sonTarih}, oncelik = ${g.oncelik}, proje_id = ${proje},
               olusturan_id = ${olusturan}, durum = ${durum}
        WHERE id = ${copy.id}
          AND (baslik, son_tarih, oncelik, proje_id, olusturan_id, durum) IS DISTINCT FROM
              (${baslik}, ${sonTarih}::timestamptz, ${g.oncelik}::smallint, ${proje}::uuid, ${olusturan}::uuid, ${durum})`);
      islenen += r.rowCount ?? 0;
      await tx.execute(sql`UPDATE tasks SET harici_degisiklik = ${at} WHERE id = ${copy.id}`);
      continue;
    }
    // A done task is not brought in for a person who never had it.
    if (g.durum !== "ACIK") continue;
    // The task may have been created here (OLUSTUR) and its webhook arrived before EKYP's answer: adopt that task.
    const [own] = await rowsOf<{ id: string }>(tx, sql`
      UPDATE tasks SET harici_id = ${g.harici_id}, baslik = ${baslik}, son_tarih = ${sonTarih}, oncelik = ${g.oncelik},
             harici_degisiklik = ${at}
      WHERE id = (
        SELECT t.id FROM tasks t
        WHERE t.atanan_id = ${atanan} AND t.harici_id IS NULL AND t.proje_id IS NOT DISTINCT FROM ${proje}::uuid AND t.baslik = ${baslik}
          AND EXISTS (SELECT 1 FROM task_sync_outbox o WHERE o.task_id = t.id AND o.eylem = 'OLUSTUR' AND o.durum <> 'REDDEDILDI')
        ORDER BY t.olusturma_zamani DESC LIMIT 1)
      RETURNING id`);
    if (own) {
      islenen++;
      continue;
    }
    const id = randomUUID();
    await tx.execute(sql`
      INSERT INTO tasks (id, atanan_id, olusturan_id, baslik, proje_id, durum, olusturma_zamani, harici_id, son_tarih, oncelik, harici_degisiklik)
      VALUES (${id}, ${atanan}, ${olusturan}, ${baslik}, ${proje}, 'ACIK', ${now.toISOString()}, ${g.harici_id}, ${sonTarih}, ${g.oncelik}, ${at})`);
    islenen++;
    if (olusturan !== atanan) await notifyAssigned(tx, { id, baslik }, atanan, olusturan, now);
  }

  // Removed from the assignees (or the task deleted): the copy is cancelled; completed work stays completed.
  const kept = new Set(people.map((p) => p.id));
  for (const copy of copies) {
    if (kept.has(copy.atanan_id)) continue;
    if (copy.durum === "ACIK") {
      await cancelCopy(tx, copy, now);
      islenen++;
    }
    await tx.execute(sql`UPDATE tasks SET harici_degisiklik = ${at} WHERE id = ${copy.id}`);
  }
  return { durum: "ISLENDI", islenen };
}

/**
 * Projects linked to verimx7 that a person may put a task in: those they already hold a synced task of (EKYP decides
 * the group membership; SyncHUB only knows it through the tasks it received).
 */
export const linkedProjectOf = (employeeId: string) => sql`
  (p.harici_id IS NOT NULL AND EXISTS (
     SELECT 1 FROM tasks x WHERE x.proje_id = p.id AND x.atanan_id = ${employeeId} AND x.harici_id IS NOT NULL))`;

/**
 * Default project of a quick add without one: the verimx7-linked project of the person's most recently planned linked
 * task (so the new task goes to verimx7 too). Null when the person has none.
 */
export async function defaultLinkedProject(x: Exec, employeeId: string): Promise<string | null> {
  const [r] = await rowsOf<{ proje_id: string }>(x, sql`
    SELECT t.proje_id FROM daily_plan_items i
    JOIN daily_plans d ON d.id = i.plan_id
    JOIN tasks t ON t.id = i.task_id
    JOIN projects p ON p.id = t.proje_id
    WHERE d.employee_id = ${employeeId} AND i.planli AND t.harici_id IS NOT NULL AND p.harici_id IS NOT NULL AND p.aktif
    ORDER BY d.is_gunu DESC, d.plan_zamani DESC NULLS LAST, t.olusturma_zamani DESC
    LIMIT 1`);
  return r?.proje_id ?? null;
}
