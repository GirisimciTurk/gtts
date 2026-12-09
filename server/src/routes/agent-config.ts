import { sql } from "drizzle-orm";
import { employeeForDay } from "../compute/shifts.js";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { AgentConfigResponse, ErrorResponse } from "@gtts/api";
import { queryRows, type Db } from "../db/client.js";
import { requireDevice, type AgentAuthOptions } from "../auth/agent-auth.js";
import type { UpdateManifest } from "../agent/update-manifest.js";
import { loadEmployee, personalWindows } from "../compute/recompute.js";
import { addDays, businessDayOf, businessDayWindow } from "../compute/tz.js";
import type { Interval } from "../compute/intervals.js";

/** Varsayılan boşta eşiği: 15 dakika. */
export const DEFAULT_IDLE_THRESHOLD_SN = 15 * 60;
export const HEARTBEAT_SN = 5 * 60;
/** Kişisel cihaz pencereleri dünden itibaren bu kadar gün için verilir (çevrimdışı çalışma payı). */
const WINDOW_DAYS_AHEAD = 3;

const hhmm = (t: string | null) => (t ? t.slice(0, 5) : null);

/** Gün penceresi `day` içindeki aralıkları `an`da keser (o günün `an`dan sonrası düşer); diğer günler aynen kalır. */
export function cutAt(windows: readonly Interval[], an: Date, day: Interval): Interval[] {
  return windows.flatMap((w) => {
    const sameDay = w.baslangic < day.bitis && w.bitis > day.baslangic;
    if (!sameDay || w.bitis <= an) return [w];
    return w.baslangic < an ? [{ baslangic: w.baslangic, bitis: an }] : [];
  });
}

/** Çalışanın bugünkü ekibinden yukarı doğru ilk tanımlı boşta eşiği. */
async function idleThreshold(db: Db, employeeId: string, tarih: string): Promise<number> {
  const [row] = await queryRows<{ esik: number | null }>(
    db,
    sql`WITH RECURSIVE zincir AS (
          SELECT u.id, u.ust_birim_id, u.bosta_esigi_sn, 0 AS derinlik
          FROM unit_memberships m JOIN org_units u ON u.id = m.unit_id
          WHERE m.employee_id = ${employeeId} AND m.baslangic <= ${tarih}::date
            AND (m.bitis IS NULL OR m.bitis > ${tarih}::date)
          UNION ALL
          SELECT u.id, u.ust_birim_id, u.bosta_esigi_sn, z.derinlik + 1
          FROM org_units u JOIN zincir z ON u.id = z.ust_birim_id
        )
        SELECT bosta_esigi_sn AS esik FROM zincir WHERE bosta_esigi_sn IS NOT NULL ORDER BY derinlik LIMIT 1`,
  );
  return row?.esik ?? DEFAULT_IDLE_THRESHOLD_SN;
}

/**
 * GET /api/v1/agent/config — şartname v2 → API → Ajan: "Boşta eşiği, mesai saatleri, öğle arası
 * penceresi, kişisel cihaz toplama penceresi". Kişisel cihazın pencereleri sunucuda hesaplanır;
 * ajan saat dilimi ve tatil kuralı bilmez, yalnızca anları karşılaştırır.
 */
export const agentConfigRoutes = (db: Db, auth: AgentAuthOptions | null, updates: UpdateManifest | null = null): FastifyPluginAsyncZod =>
  async (app) => {
    app.get(
      "/agent/config",
      {
        preHandler: requireDevice(db, auth),
        schema: {
          tags: ["ajan"],
          summary: "Ajan ayarları, kişisel cihaz toplama pencereleri ve mesai pencereleri",
          security: [{ cihazSertifikasi: [], ajanToken: [] }],
          response: { 200: AgentConfigResponse, 401: ErrorResponse, 403: ErrorResponse, 503: ErrorResponse },
        },
      },
      async (req) => {
        const device = req.authDevice!;
        const emp = (await loadEmployee(db, device.employeeId))!;
        const now = new Date();
        const bugun = businessDayOf(now, emp.saatDilimi);
        const gunluk = await employeeForDay(db, emp, bugun); // bugünün vardiyası varsa onun saatleri
        const pencereler = await personalWindows(db, emp, addDays(bugun, -1), addDays(bugun, WINDOW_DAYS_AHEAD));
        // Akşam raporu onaylandıysa (günü kapattı) mesai penceresi o anda biter: tepside "Çıkış" serbesttir.
        // Kişisel cihazda "Günü kapat" toplamayı zaten kapatır (collection_overrides).
        const [kapanis] = await queryRows<{ rapor_zamani: Date }>(
          db,
          sql`SELECT rapor_zamani FROM daily_plans
              WHERE employee_id = ${emp.id} AND is_gunu = ${bugun}::date AND onaylandi AND rapor_zamani IS NOT NULL`,
        );
        const mesaiPencereleri = kapanis ? cutAt(pencereler, kapanis.rapor_zamani, businessDayWindow(bugun, emp.saatDilimi)) : pencereler;
        const iso = (list: readonly Interval[]) => list.map((w) => ({ baslangic: w.baslangic.toISOString(), bitis: w.bitis.toISOString() }));

        return {
          bosta_esigi_sn: await idleThreshold(db, emp.id, bugun),
          heartbeat_sn: HEARTBEAT_SN,
          saat_dilimi: emp.saatDilimi,
          mesai: gunluk.mesaiBaslangic && gunluk.mesaiBitis ? { baslangic: hhmm(gunluk.mesaiBaslangic)!, bitis: hhmm(gunluk.mesaiBitis)! } : null,
          calisma_gunleri: gunluk.calismaGunleri,
          ogle_arasi: emp.ogleBaslangic && emp.ogleBitis ? { baslangic: hhmm(emp.ogleBaslangic)!, bitis: hhmm(emp.ogleBitis)! } : null,
          sahiplik: device.sahiplik,
          // 9 Aralık 2026'dan beri şirket cihazında da: mesai dışında izlenmez (kişisel cihazla aynı pencere).
          toplama_pencereleri: iso(pencereler),
          mesai_pencereleri: iso(mesaiPencereleri),
          gecerlilik_bitis: new Date(now.getTime() + WINDOW_DAYS_AHEAD * 86_400_000).toISOString(),
          guncelleme: device.platform === "windows" && updates ? await updates.windows() : null,
        };
      },
    );
  };
