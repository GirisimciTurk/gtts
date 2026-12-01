/**
 * Onay kuyruğu: saha bildirimleri (CRM). Şartname v2 → API → /field-days, /field-days/{id}/decision;
 * Kim neyi görür, kural 7 (yönlendirme: src/approvals/approver.ts).
 *
 * Liste izleyen bağlamında okunur: ekip arkadaşı ve ofis müdürü `saha_gorunumu` üzerinden yalnızca
 * "sahada" bilgisini görür. Kuyruk (bekleyen=true) yalnızca kullanıcının onaylayan olarak hesaplandığı
 * talepleri döner. Karar denetim kaydına yazılır; onaylanan gün yeniden hesaplanır.
 */
import { sql } from "drizzle-orm";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import {
  DecisionParams,
  DecisionRequest,
  DecisionResponse,
  ErrorResponse,
  FieldDaysListResponse,
  FieldDaysQuery,
} from "@gtts/api";
import { queryRows, withViewer, type Db } from "../db/client.js";
import { requireUser, type UserAuthOptions } from "../auth/user-token.js";
import { HttpError } from "../http-error.js";
import { audit } from "../audit.js";
import { canDecide, resolveApprover } from "../approvals/approver.js";
import { addDays, businessDayOf } from "../compute/tz.js";
import { enqueueDays } from "../compute/queue.js";

const errors = { 400: ErrorResponse, 401: ErrorResponse, 403: ErrorResponse, 404: ErrorResponse, 409: ErrorResponse, 503: ErrorResponse };
const security = [{ crmKullanici: [] }];

interface Row {
  id: string;
  employee_id: string;
  crm_personel_id: string;
  ad_soyad: string | null;
  saat_dilimi: string;
  baslangic: Date;
  bitis: Date;
  durum: "BEKLIYOR" | "ONAYLANDI" | "REDDEDILDI" | "IPTAL" | null;
  crm_musteri_id: string | null;
  not_metni: string | null;
}

export const approvalRoutes = (db: Db, auth: UserAuthOptions | null): FastifyPluginAsyncZod =>
  async (app) => {
    app.addHook("preHandler", requireUser(db, auth));

    app.get(
      "/field-days",
      {
        schema: {
          tags: ["onay"],
          summary: "Saha bildirimleri ya da onay kuyruğu (bekleyen=true)",
          description:
            "Varsayılan aralık son 30 gün ve sonraki 30 gün. Ekip arkadaşı ve ofis müdürü yalnızca 'sahada' bilgisini görür " +
            "(durum, müşteri ve not null). bekleyen=true: kararı kullanıcıya düşen bekleyen bildirimler.",
          security,
          querystring: FieldDaysQuery,
          response: { 200: FieldDaysListResponse, ...errors },
        },
      },
      async (req) => {
        const user = req.authUser!;
        const bugun = businessDayOf(new Date(), user.saatDilimi);
        const from = req.query.from ?? addDays(bugun, -30);
        const to = req.query.to ?? addDays(bugun, 30);
        if (to < from) throw new HttpError(400, "Bitiş tarihi başlangıçtan önce olamaz");
        const viewer = { employeeId: user.employeeId, ik: user.roller.has("IK") };

        const rows = await withViewer(db, viewer, (v) =>
          req.query.bekleyen
            ? // Kuyruk: karar verebilen yönetici tabloyu RLS ile okuyabilir (yönetici zinciri, vekalet dahil).
              queryRows<Row>(v, sql`
                SELECT f.id, f.employee_id, e.crm_personel_id, e.ad_soyad, e.saat_dilimi,
                       lower(coalesce(f.gerceklesen, f.planlanan)) AS baslangic, upper(coalesce(f.gerceklesen, f.planlanan)) AS bitis,
                       f.durum, f.crm_musteri_id, f.not_metni
                FROM field_days f JOIN employees e ON e.id = f.employee_id
                WHERE f.durum = 'BEKLIYOR' AND f.employee_id <> gtts_izleyen()
                ORDER BY f.talep_zamani`)
            : queryRows<Row>(v, sql`
                SELECT s.id, s.employee_id, e.crm_personel_id, e.ad_soyad, e.saat_dilimi,
                       lower(s.aralik) AS baslangic, upper(s.aralik) AS bitis, s.durum, s.crm_musteri_id, s.not_metni
                FROM saha_gorunumu s JOIN employees e ON e.id = s.employee_id
                WHERE s.aralik && tstzrange(${from}::date - 1, ${to}::date + 2)
                ORDER BY lower(s.aralik), e.ad_soyad NULLS LAST`),
        );

        const tarihOf = (r: Row) => businessDayOf(r.baslangic, r.saat_dilimi);
        const items = await Promise.all(
          rows.map(async (r) => {
            const tarih = tarihOf(r);
            const karar_verebilir =
              r.durum === "BEKLIYOR" &&
              (req.query.bekleyen
                ? (await resolveApprover(db, r.employee_id, tarih)) === user.employeeId
                : await canDecide(db, user.employeeId, r.employee_id, tarih));
            return { r, tarih, karar_verebilir };
          }),
        );
        return {
          saha_gunleri: items
            .filter((x) => (req.query.bekleyen ? x.karar_verebilir : x.tarih >= from && x.tarih <= to))
            .map(({ r, karar_verebilir }) => ({
              id: r.id,
              calisan: { employee_id: r.employee_id, crm_personel_id: r.crm_personel_id, ad_soyad: r.ad_soyad },
              aralik: { baslangic: r.baslangic.toISOString(), bitis: r.bitis.toISOString() },
              durum: r.durum,
              crm_musteri_id: r.crm_musteri_id,
              not_metni: r.not_metni,
              karar_verebilir,
            })),
        };
      },
    );

    app.post(
      "/field-days/:id/decision",
      {
        schema: {
          tags: ["onay"],
          summary: "Saha bildirimi onayı ya da reddi",
          description:
            "Karar verebilenler: hesaplanan onaylayan (doğrudan yönetici, vekili ya da üst kademe) ve yönetici zinciri. " +
            "Onaylanan saha günü beklenen çalışma takvimine SAHA olarak işlenir ve gün yeniden hesaplanır.",
          security,
          params: DecisionParams,
          body: DecisionRequest,
          response: { 200: DecisionResponse, ...errors },
        },
      },
      async (req) => {
        const user = req.authUser!;
        const [f] = await queryRows<{ employee_id: string; saat_dilimi: string; baslangic: Date; bitis: Date; durum: string }>(
          db,
          sql`SELECT f.employee_id, e.saat_dilimi, lower(coalesce(f.gerceklesen, f.planlanan)) AS baslangic,
                     upper(coalesce(f.gerceklesen, f.planlanan)) AS bitis, f.durum
              FROM field_days f JOIN employees e ON e.id = f.employee_id WHERE f.id = ${req.params.id}`,
        );
        if (!f) throw new HttpError(404, "Saha bildirimi bulunamadı");
        const tarih = businessDayOf(f.baslangic, f.saat_dilimi);
        if (!(await canDecide(db, user.employeeId, f.employee_id, tarih))) throw new HttpError(403, "Bu bildirime karar verme yetkin yok");
        if (f.durum !== "BEKLIYOR") throw new HttpError(409, "Bu bildirime zaten karar verilmiş");

        const durum = req.body.karar === "ONAYLA" ? "ONAYLANDI" : "REDDEDILDI";
        const gerekce = req.body.gerekce?.trim() || null;
        const karar = await db.transaction(async (tx) => {
          const res = await tx.execute(sql`
            UPDATE field_days SET durum = ${durum}, onaylayan = ${user.employeeId}, karar_zamani = now(), karar_gerekcesi = ${gerekce}
            WHERE id = ${req.params.id} AND durum = 'BEKLIYOR' RETURNING karar_zamani`);
          const row = res.rows[0] as { karar_zamani: string } | undefined;
          if (!row) return null;
          if (durum === "ONAYLANDI") await enqueueDays(tx, f.employee_id, [f.baslangic, new Date(f.bitis.getTime() - 1)]);
          await audit(tx, user.employeeId, durum === "ONAYLANDI" ? "SAHA_ONAY" : "SAHA_RED", `field_day:${req.params.id}`, {
            calisan: f.employee_id,
            gerekce,
          });
          return new Date(row.karar_zamani);
        });
        if (!karar) throw new HttpError(409, "Bu bildirime zaten karar verilmiş");
        return { id: req.params.id, durum, onaylayan: user.employeeId, karar_zamani: karar.toISOString() } as const;
      },
    );
  };
