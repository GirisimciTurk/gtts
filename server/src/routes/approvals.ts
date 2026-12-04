/**
 * Onay kuyruğu: saha bildirimleri ve düzeltme talepleri (CRM). Şartname v2 → API → /field-days, /field-days/{id}/decision;
 * Kim neyi görür, kural 7 (yönlendirme: src/approvals/approver.ts).
 *
 * Liste izleyen bağlamında okunur: ekip arkadaşı ve ofis müdürü `saha_gorunumu` üzerinden yalnızca
 * "sahada" bilgisini görür. Kuyruk (bekleyen=true) yalnızca kullanıcının onaylayan olarak hesaplandığı
 * talepleri döner. Karar denetim kaydına yazılır; onaylanan gün yeniden hesaplanır.
 *
 * Düzeltme: çalışan kendi gününe talep açar; eski değer sunucuda o anki kayıttan doldurulur. Onaylanan
 * düzeltme ayrı kayıt olarak eklenir (classifications / allocations kaynak DUZELTME, onaylı saha günü ya
 * da MESAI için onaylı talebin kendisi); ham olaylar değişmez.
 */
import { sql } from "drizzle-orm";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import {
  CorrectionCreate,
  Correction,
  CorrectionsQuery,
  CorrectionsResponse,
  DecisionParams,
  DecisionRequest,
  DecisionResponse,
  ErrorResponse,
  FieldDay,
  FieldDayRequest,
  FieldDaysListResponse,
  FieldDaysQuery,
} from "@gtts/api";
import { queryRows, withViewer, type Db } from "../db/client.js";
import { requireUser, type UserAuthOptions } from "../auth/user-token.js";
import { HttpError } from "../http-error.js";
import { audit } from "../audit.js";
import { canDecide, ownsQueue } from "../approvals/approver.js";
import { addDays, businessDayOf, businessDayWindow } from "../compute/tz.js";
import { correctionSelect, createCorrection, toCorrection, type CorrectionRow } from "../corrections.js";
import { submitFieldDay } from "../field-days.js";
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
                ? await ownsQueue(db, user.employeeId, user.roller.has("IK"), r.employee_id, tarih)
                : await canDecide(db, user.employeeId, r.employee_id, tarih, undefined, user.roller.has("IK")));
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
      "/field-days",
      {
        schema: {
          tags: ["onay"],
          summary: "Kendi saha bildirimimi açar ya da gerçekleşen saatleri girer (CRM)",
          description:
            "Ajandaki /agent/field-days ile aynı kurallar: başlangıcı geçmiş bildirim gerekçe ister, aynı kimlikle tekrar " +
            "gönderim çift kayıt açmaz, çakışan bildirim 409. Bildirim doğrudan yöneticinin onay kuyruğuna düşer. Konum istenmez.",
          security,
          body: FieldDayRequest,
          response: { 200: FieldDay, 201: FieldDay, ...errors },
        },
      },
      async (req, reply) => {
        const { created, field } = await submitFieldDay(db, req.authUser!.employeeId, req.body);
        return reply.code(created ? 201 : 200).send(field);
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
        if (!(await canDecide(db, user.employeeId, f.employee_id, tarih, undefined, user.roller.has("IK")))) throw new HttpError(403, "Bu bildirime karar verme yetkin yok");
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

    // ───────────── Düzeltme talepleri ─────────────

    app.get(
      "/corrections",
      {
        schema: {
          tags: ["onay"],
          summary: "Düzeltme talepleri ya da onay kuyruğu (bekleyen=true)",
          description: "Çalışan kendi taleplerini, yönetici zinciri ekibinin taleplerini görür. Varsayılan aralık son 30 gün ve sonraki 30 gün.",
          security,
          querystring: CorrectionsQuery,
          response: { 200: CorrectionsResponse, ...errors },
        },
      },
      async (req) => {
        const user = req.authUser!;
        const bugun = businessDayOf(new Date(), user.saatDilimi);
        const from = req.query.from ?? addDays(bugun, -30);
        const to = req.query.to ?? addDays(bugun, 30);
        const viewer = { employeeId: user.employeeId, ik: user.roller.has("IK") };
        const rows = await withViewer(db, viewer, (v) =>
          queryRows<CorrectionRow>(
            v,
            req.query.bekleyen
              ? sql`${correctionSelect} WHERE c.durum = 'BEKLIYOR' AND c.employee_id <> gtts_izleyen() ORDER BY c.talep_zamani`
              : sql`${correctionSelect} WHERE c.is_gunu BETWEEN ${from}::date AND ${to}::date ORDER BY c.is_gunu DESC, c.talep_zamani DESC`,
          ),
        );
        const items = await Promise.all(
          rows.map(async (r) => {
            const karar_verebilir =
              r.durum === "BEKLIYOR" &&
              (req.query.bekleyen
                ? await ownsQueue(db, user.employeeId, user.roller.has("IK"), r.employee_id, r.is_gunu)
                : await canDecide(db, user.employeeId, r.employee_id, r.is_gunu, undefined, user.roller.has("IK")));
            return { r, karar_verebilir };
          }),
        );
        return {
          duzeltmeler: items.filter((x) => !req.query.bekleyen || x.karar_verebilir).map((x) => toCorrection(x.r, x.karar_verebilir)),
        };
      },
    );

    app.post(
      "/corrections",
      {
        schema: {
          tags: ["onay"],
          summary: "Kendi günüm için düzeltme talebi açar",
          description:
            "Türler: SINIFLANDIRMA, GOREV (bana atanmış görev), SAHA (bildirimsiz saha), MESAI (geliş/çıkış). " +
            "Aralık ve saatler o iş gününün içinde ve geçmişte olmalı. Talep doğrudan yöneticiye gider.",
          security,
          body: CorrectionCreate,
          response: { 201: Correction, ...errors },
        },
      },
      async (req, reply) => {
        const id = await createCorrection(db, req.authUser!.employeeId, req.body);
        const [row] = await queryRows<CorrectionRow>(db, sql`${correctionSelect} WHERE c.id = ${id}`);
        return reply.code(201).send(toCorrection(row!, false));
      },
    );

    app.post(
      "/corrections/:id/decision",
      {
        schema: {
          tags: ["onay"],
          summary: "Düzeltme talebi onayı ya da reddi",
          description: "Onaylanan düzeltme ayrı kayıt olarak eklenir ve gün yeniden hesaplanır. Karar denetim kaydına yazılır.",
          security,
          params: DecisionParams,
          body: DecisionRequest,
          response: { 200: DecisionResponse, ...errors },
        },
      },
      async (req) => {
        const user = req.authUser!;
        const [c] = await queryRows<CorrectionRow & { saat_dilimi: string }>(
          db,
          sql`SELECT c.id, c.employee_id, c.is_gunu::text AS is_gunu, c.tur, c.yeni_deger, c.durum, e.saat_dilimi
              FROM corrections c JOIN employees e ON e.id = c.employee_id WHERE c.id = ${req.params.id}`,
        );
        if (!c) throw new HttpError(404, "Düzeltme talebi bulunamadı");
        if (!(await canDecide(db, user.employeeId, c.employee_id, c.is_gunu, undefined, user.roller.has("IK")))) throw new HttpError(403, "Bu talebe karar verme yetkin yok");
        if (c.durum !== "BEKLIYOR") throw new HttpError(409, "Bu talebe zaten karar verilmiş");

        const durum = req.body.karar === "ONAYLA" ? "ONAYLANDI" : "REDDEDILDI";
        const gerekce = req.body.gerekce?.trim() || null;
        const d = c.yeni_deger;
        const karar = await db.transaction(async (tx) => {
          const res = await tx.execute(sql`
            UPDATE corrections SET durum = ${durum}, onaylayan = ${user.employeeId}, karar_zamani = now(), karar_gerekcesi = ${gerekce}
            WHERE id = ${c.id} AND durum = 'BEKLIYOR' RETURNING karar_zamani`);
          const row = res.rows[0] as { karar_zamani: string } | undefined;
          if (!row) return null;
          if (durum === "ONAYLANDI") {
            if (d.tur === "SINIFLANDIRMA") {
              await tx.execute(sql`
                INSERT INTO classifications (employee_id, aralik, kategori, kaynak)
                VALUES (${c.employee_id}, tstzrange(${d.aralik.baslangic}, ${d.aralik.bitis}), ${d.kategori}, 'DUZELTME')`);
            } else if (d.tur === "GOREV") {
              await tx.execute(sql`
                INSERT INTO allocations (employee_id, is_gunu, aralik, task_id, kaynak)
                VALUES (${c.employee_id}, ${c.is_gunu}::date, tstzrange(${d.aralik.baslangic}, ${d.aralik.bitis}), ${d.task_id}, 'DUZELTME')`);
            } else if (d.tur === "SAHA") {
              const overlap = await tx.execute(sql`
                SELECT 1 FROM field_days WHERE employee_id = ${c.employee_id} AND durum IN ('BEKLIYOR','ONAYLANDI')
                  AND coalesce(gerceklesen, planlanan) && tstzrange(${d.aralik.baslangic}, ${d.aralik.bitis})`);
              if (overlap.rowCount) throw new HttpError(409, "Bu aralıkla çakışan bir saha bildirimi var; önce o bildirime karar verilmeli");
              await tx.execute(sql`
                INSERT INTO field_days (id, employee_id, planlanan, gerceklesen, crm_musteri_id, not_metni, durum, onaylayan, karar_zamani, sonradan)
                VALUES (gen_random_uuid(), ${c.employee_id}, tstzrange(${d.aralik.baslangic}, ${d.aralik.bitis}),
                        tstzrange(${d.aralik.baslangic}, ${d.aralik.bitis}), ${d.crm_musteri_id}, ${d.not_metni}, 'ONAYLANDI',
                        ${user.employeeId}, now(), true)`);
            }
            await enqueueDays(tx, c.employee_id, [businessDayWindow(c.is_gunu, c.saat_dilimi).baslangic]);
          }
          await audit(tx, user.employeeId, durum === "ONAYLANDI" ? "DUZELTME_ONAY" : "DUZELTME_RED", `correction:${c.id}`, {
            calisan: c.employee_id,
            tur: c.tur,
            gerekce,
          });
          return new Date(row.karar_zamani);
        });
        if (!karar) throw new HttpError(409, "Bu talebe zaten karar verilmiş");
        return { id: c.id, durum, onaylayan: user.employeeId, karar_zamani: karar.toISOString() } as const;
      },
    );
  };
