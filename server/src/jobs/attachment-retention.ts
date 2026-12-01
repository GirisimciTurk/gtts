/**
 * Ek kilit süreleri. Şartname v2 → Kanıt değeri, 2: "Kilit süresi yüklemede 1 yıl olarak konur ve bağlı
 * kayıt saklama süresinde olduğu sürece zamanlanmış bir işle her yıl uzatılır; çalışan ayrılınca
 * 'ayrılış + 6 yıl' tarihine sabitlenir."
 *
 * Ayrılmamış çalışanın ekinde kilidin bitmesine 30 günden az kaldıysa kilit bugünden 1 yıl sonraya;
 * ayrılan çalışanın ekinde ayrılış + 6 yıla uzatılır. Kilit hiçbir zaman kısaltılmaz (nesne kilidi de
 * yönetişim modunda kısaltmaya izin vermez). Günlük işin içinde çalışır.
 */
import { sql } from "drizzle-orm";
import type { FastifyBaseLogger } from "fastify";
import { queryRows, type Db } from "../db/client.js";
import type { ObjectStore } from "../attachments/store.js";

const RENEW_BEFORE = "30 days";
const BATCH = 500;

export async function extendAttachmentLocks(
  db: Db,
  store: ObjectStore,
  now = new Date(),
  log?: FastifyBaseLogger,
): Promise<{ uzatilan: number; hatali: number }> {
  const n = now.toISOString();
  const rows = await queryRows<{ id: string; depo_anahtari: string; hedef: Date }>(
    db,
    sql`SELECT a.id, a.depo_anahtari,
               CASE WHEN e.ayrilis IS NOT NULL THEN (e.ayrilis + interval '6 years')::timestamptz
                    ELSE ${n}::timestamptz + interval '1 year' END AS hedef
        FROM attachments a JOIN employees e ON e.id = a.employee_id
        WHERE a.durum <> 'IMHA'
          AND CASE WHEN e.ayrilis IS NOT NULL THEN a.kilit_bitis < (e.ayrilis + interval '6 years')::timestamptz
                   ELSE a.kilit_bitis < ${n}::timestamptz + ${RENEW_BEFORE}::interval END
        ORDER BY a.kilit_bitis
        LIMIT ${BATCH}`,
  );
  let uzatilan = 0;
  let hatali = 0;
  for (const r of rows) {
    try {
      await store.extendRetention(r.depo_anahtari, r.hedef);
      await db.execute(sql`UPDATE attachments SET kilit_bitis = ${r.hedef.toISOString()} WHERE id = ${r.id} AND kilit_bitis < ${r.hedef.toISOString()}`);
      uzatilan++;
    } catch (err) {
      hatali++;
      log?.error({ err, attachment: r.id }, "ek kilidi uzatılamadı");
    }
  }
  return { uzatilan, hatali };
}
