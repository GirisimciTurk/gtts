/**
 * Fazla çalışma onayı (CRM). Haftalık 45 saati aşan net çalışma (yalnızca Türkiye'deki çalışanlar),
 * hafta bittikten sonra onaylayanın kuyruğuna düşer (src/approvals/approver.ts: doğrudan yönetici, vekil
 * ya da üst; onaylayanı olmayan talep İK'ya). Karar hafta başına bir satırdır; onaylanan süre
 * hesaplanandan az olabilir (kısmi onay gerekçe ister). Karardan sonra hesap değişirse hafta yeniden
 * bekler. Puantaj onaylanan süreyi ayrı sütunda verir.
 */
import { sql } from "drizzle-orm";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { ErrorResponse, OvertimeDecisionRequest, OvertimeListResponse, OvertimeQuery, type OvertimeWeek } from "@gtts/api";
import { queryRows, type Db } from "../db/client.js";
import { requireUser, type UserAuthOptions } from "../auth/user-token.js";
import { HttpError } from "../http-error.js";
import { audit } from "../audit.js";
import { canDecide, ownsQueue } from "../approvals/approver.js";
import { addDays, businessDayOf } from "../compute/tz.js";
import { WEEKLY_LIMIT_SN } from "../compute/exceptions.js";

const errors = { 400: ErrorResponse, 401: ErrorResponse, 403: ErrorResponse, 404: ErrorResponse, 409: ErrorResponse, 503: ErrorResponse };
const security = [{ crmKullanici: [] }];

/** Karardan sonra hesabın bu kadar (sn) değişmesi haftayı yeniden kuyruğa düşürür. */
const DEGISIM_ESIGI_SN = 60;

interface WeekRow {
  employee_id: string;
  crm_personel_id: string;
  ad_soyad: string | null;
  saat_dilimi: string;
  hafta: string;
  net: string;
  durum: "ONAYLANDI" | "REDDEDILDI" | null;
  hesaplanan_sn: number | null;
  onaylanan_sn: number | null;
  karar_veren: string | null;
  gerekce: string | null;
  karar_zamani: Date | null;
}

/** Biten haftalar: haftanın Pazar günü, çalışanın bugününden önce. */
async function weeks(db: Db, from: string, to: string, kisi: string | null): Promise<WeekRow[]> {
  return queryRows<WeekRow>(
    db,
    sql`SELECT h.employee_id, e.crm_personel_id, e.ad_soyad, e.saat_dilimi, h.hafta::text, h.net,
               d.durum, d.hesaplanan_sn, d.onaylanan_sn, k.ad_soyad AS karar_veren, d.gerekce, d.karar_zamani
        FROM (SELECT employee_id, date_trunc('week', is_gunu)::date AS hafta, sum(coalesce(net_calisma_sn, 0)) AS net
              FROM daily_summaries
              WHERE is_gunu >= date_trunc('week', ${from}::date) AND is_gunu <= ${to}::date
                AND (${kisi}::uuid IS NULL OR employee_id = ${kisi}::uuid)
              GROUP BY 1, 2) h
        JOIN employees e ON e.id = h.employee_id AND e.ulke = 'TR'
        LEFT JOIN overtime_decisions d ON d.employee_id = h.employee_id AND d.hafta = h.hafta
        LEFT JOIN employees k ON k.id = d.karar_veren
        WHERE h.net > ${WEEKLY_LIMIT_SN} OR d.employee_id IS NOT NULL
        ORDER BY h.hafta DESC, e.ad_soyad NULLS LAST`,
  );
}

const bittiMi = (r: WeekRow, now: Date) => addDays(r.hafta, 6) < businessDayOf(now, r.saat_dilimi);
const fazlaOf = (r: WeekRow) => Math.max(0, Number(r.net) - WEEKLY_LIMIT_SN);
const bekliyorMu = (r: WeekRow) => {
  const fazla = fazlaOf(r);
  return r.durum === null ? fazla > 0 : Math.abs(fazla - (r.hesaplanan_sn ?? 0)) >= DEGISIM_ESIGI_SN;
};

function toWeek(r: WeekRow, karar_verebilir: boolean): OvertimeWeek {
  return {
    calisan: { employee_id: r.employee_id, crm_personel_id: r.crm_personel_id, ad_soyad: r.ad_soyad },
    hafta: r.hafta,
    net_calisma_sn: Number(r.net),
    fazla_sn: fazlaOf(r),
    karar:
      r.durum === null
        ? null
        : {
            durum: r.durum,
            hesaplanan_sn: r.hesaplanan_sn!,
            onaylanan_sn: r.onaylanan_sn!,
            karar_veren: r.karar_veren,
            gerekce: r.gerekce,
            karar_zamani: r.karar_zamani!.toISOString(),
          },
    bekliyor: bekliyorMu(r),
    karar_verebilir,
  };
}

/** Puantaj için haftanın onay durumu. Hesap karardan sonra düştüyse onaylanan da düşer. */
export function weekApproval(fazla: number, karar: { hesaplanan_sn: number; onaylanan_sn: number } | undefined) {
  if (!karar) return { onayli_fazla_sn: null, onay_bekliyor: fazla > 0 };
  return { onayli_fazla_sn: Math.min(karar.onaylanan_sn, fazla), onay_bekliyor: Math.abs(fazla - karar.hesaplanan_sn) >= DEGISIM_ESIGI_SN };
}

/** Ayın haftalarına verilmiş kararlar: "employee_id|hafta" → karar. */
export async function overtimeDecisions(db: Db, ids: string[], ilk: string, son: string) {
  if (ids.length === 0) return new Map<string, { hesaplanan_sn: number; onaylanan_sn: number }>();
  const rows = await queryRows<{ employee_id: string; hafta: string; hesaplanan_sn: number; onaylanan_sn: number }>(
    db,
    sql`SELECT employee_id, hafta::text, hesaplanan_sn, onaylanan_sn FROM overtime_decisions
        WHERE employee_id = ANY(${sql.param(ids)}::uuid[]) AND hafta + 6 BETWEEN ${ilk}::date AND ${son}::date`,
  );
  return new Map(rows.map((r) => [`${r.employee_id}|${r.hafta}`, r]));
}

export const overtimeRoutes = (db: Db, auth: UserAuthOptions | null): FastifyPluginAsyncZod =>
  async (app) => {
    app.addHook("preHandler", requireUser(db, auth));

    app.get(
      "/overtime",
      {
        schema: {
          tags: ["onay"],
          summary: "Haftalık fazla çalışma: kendi haftalarım ya da onay kuyruğu (bekleyen=true)",
          description:
            "Haftalık 45 saati aşan net çalışma (yalnızca Türkiye). Varsayılan aralık son 8 hafta. bekleyen=true: hafta bitmiş, " +
            "kararı kullanıcıya düşen ve karar verilmemiş (ya da karardan sonra hesabı değişmiş) haftalar.",
          security,
          querystring: OvertimeQuery,
          response: { 200: OvertimeListResponse, ...errors },
        },
      },
      async (req) => {
        const user = req.authUser!;
        const now = new Date();
        const bugun = businessDayOf(now, user.saatDilimi);
        const from = req.query.from ?? addDays(bugun, -56);
        const to = req.query.to ?? bugun;
        if (to < from) throw new HttpError(400, "Bitiş tarihi başlangıçtan önce olamaz");
        const hr = user.roller.has("IK");
        if (!req.query.bekleyen) {
          const rows = await weeks(db, from, to, user.employeeId);
          return { haftalar: rows.map((r) => toWeek(r, false)) };
        }
        const rows = (await weeks(db, from, to, null)).filter((r) => r.employee_id !== user.employeeId && bittiMi(r, now) && bekliyorMu(r));
        const sahip = await Promise.all(rows.map((r) => ownsQueue(db, user.employeeId, hr, r.employee_id, addDays(r.hafta, 6), now)));
        return { haftalar: rows.filter((_, i) => sahip[i]).map((r) => toWeek(r, true)) };
      },
    );

    app.post(
      "/overtime/decision",
      {
        schema: {
          tags: ["onay"],
          summary: "Bir haftanın fazla çalışmasını onaylar (tamamı ya da bir kısmı) ya da reddeder",
          description:
            "Hafta bitmiş olmalı. Kısmi onay ve ret gerekçe ister. Önceki karar varsa yerine yazılır; ikisi de denetim kaydında kalır.",
          security,
          body: OvertimeDecisionRequest,
          response: { 200: OvertimeListResponse.shape.haftalar.element, ...errors },
        },
      },
      async (req) => {
        const user = req.authUser!;
        const now = new Date();
        const b = req.body;
        const [hafta] = await queryRows<{ pazartesi: string }>(db, sql`SELECT date_trunc('week', ${b.hafta}::date)::date::text AS pazartesi`);
        if (hafta!.pazartesi !== b.hafta) throw new HttpError(400, "Hafta Pazartesi günüyle verilmeli");
        const [r] = await weeks(db, b.hafta, addDays(b.hafta, 6), b.employee_id);
        if (!r || r.hafta !== b.hafta) throw new HttpError(404, "Bu hafta için fazla çalışma yok");
        if (!bittiMi(r, now)) throw new HttpError(400, "Hafta bitmeden karar verilemez");
        const fazla = fazlaOf(r);
        if (fazla === 0) throw new HttpError(404, "Bu hafta için fazla çalışma yok");
        if (!(await canDecide(db, user.employeeId, r.employee_id, addDays(r.hafta, 6), now, user.roller.has("IK"))))
          throw new HttpError(403, "Bu haftaya karar verme yetkin yok");

        const onay = b.karar === "ONAYLA";
        const onaylanan = onay ? (b.onaylanan_sn ?? fazla) : 0;
        if (onaylanan > fazla) throw new HttpError(400, "Onaylanan süre hesaplanan fazla çalışmadan çok olamaz");
        const gerekce = b.gerekce?.trim() || null;
        if (onay && onaylanan < fazla && !gerekce) throw new HttpError(400, "Kısmi onay için gerekçe yazılmalı");
        const durum = onay ? "ONAYLANDI" : "REDDEDILDI";
        await db.transaction(async (tx) => {
          await tx.execute(sql`
            INSERT INTO overtime_decisions (employee_id, hafta, hesaplanan_sn, onaylanan_sn, durum, karar_veren, gerekce)
            VALUES (${r.employee_id}, ${r.hafta}::date, ${fazla}, ${onaylanan}, ${durum}, ${user.employeeId}, ${gerekce})
            ON CONFLICT (employee_id, hafta) DO UPDATE SET hesaplanan_sn = EXCLUDED.hesaplanan_sn, onaylanan_sn = EXCLUDED.onaylanan_sn,
              durum = EXCLUDED.durum, karar_veren = EXCLUDED.karar_veren, gerekce = EXCLUDED.gerekce, karar_zamani = now()`);
          await audit(tx, user.employeeId, onay ? "FAZLA_CALISMA_ONAY" : "FAZLA_CALISMA_RED", `overtime:${r.employee_id}:${r.hafta}`, {
            calisan: r.employee_id,
            hafta: r.hafta,
            hesaplanan_sn: fazla,
            onaylanan_sn: onaylanan,
            gerekce,
          });
        });
        const [yeni] = await weeks(db, b.hafta, addDays(b.hafta, 6), b.employee_id);
        return toWeek(yeni!, false);
      },
    );
  };
