/**
 * Vardiyalar (yönetim): şablonlar ve kişi-gün atamaları. Hesaplama: src/compute/shifts.ts.
 * Şablonları MESAI_DUZENLE yetkisi olan (herhangi bir kapsamda) yönetir; atamada kişinin birimi
 * MESAI_DUZENLE kapsamında olmalı. Şablonun saatleri, şablon yetki kapsamı dışındaki birimlerde de
 * atanmışsa yalnızca şirket genelinde MESAI_DUZENLE yetkisi olanca değiştirilir (değişiklik o birimlerin
 * kapanmış günlerini de yeniden hesaplatır). Geçmiş günlere yazılan atama o günleri yeniden hesaplatır.
 * Her değişiklik denetim kaydına yazılır.
 */
import { sql } from "drizzle-orm";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import {
  ErrorResponse,
  ShiftAssign,
  ShiftAssignResponse,
  ShiftScheduleQuery,
  ShiftScheduleResponse,
  ShiftTemplate,
  ShiftTemplateCreate,
  ShiftTemplateParams,
  ShiftTemplatesResponse,
  ShiftTemplateUpdate,
} from "@gtts/api";
import { queryRows, type Db } from "../db/client.js";
import { requireUser, type UserAuthOptions } from "../auth/user-token.js";
import { covers, hasAny } from "../auth/permissions.js";
import { HttpError } from "../http-error.js";
import { audit } from "../audit.js";
import { addDays, businessDayOf } from "../compute/tz.js";
import { enqueueDates, REQUEUE } from "../compute/queue.js";

const errors = { 400: ErrorResponse, 401: ErrorResponse, 403: ErrorResponse, 404: ErrorResponse, 409: ErrorResponse, 503: ErrorResponse };
const security = [{ crmKullanici: [] }];
const tags = ["yönetim"];

const templateSelect = sql`SELECT id, ad, to_char(baslangic, 'HH24:MI') AS baslangic, to_char(bitis, 'HH24:MI') AS bitis, aktif FROM shift_templates`;

/** İş günü 05:00'te başlar: vardiya 05:00'ten önce başlayamaz, gece yarısını geçen vardiya en geç 05:00'te biter. */
function checkTemplate(baslangic: string, bitis: string) {
  if (baslangic === bitis) throw new HttpError(400, "Vardiyanın başlangıcı ve bitişi aynı olamaz");
  if (baslangic < "05:00") throw new HttpError(400, "Vardiya 05:00'ten önce başlayamaz (iş günü 05:00'te başlar)");
  if (bitis < baslangic && bitis > "05:00") throw new HttpError(400, "Gece yarısını geçen vardiya en geç 05:00'te bitmeli");
}

interface PersonRow {
  id: string;
  crm_personel_id: string;
  ad_soyad: string | null;
  birim_id: string | null;
  birim: string | null;
  saat_dilimi: string;
  esnek_mesai: boolean;
  mesai_baslangic: string | null;
  mesai_bitis: string | null;
  calisma_gunleri: number[];
  genel_mudur: boolean;
  sirket_yoneticisi: boolean;
}

const personSelect = sql`
  SELECT e.id, e.crm_personel_id, e.ad_soyad, m.unit_id AS birim_id, u.ad AS birim, e.saat_dilimi, e.esnek_mesai,
         to_char(e.mesai_baslangic, 'HH24:MI') AS mesai_baslangic, to_char(e.mesai_bitis, 'HH24:MI') AS mesai_bitis,
         e.calisma_gunleri::int[] AS calisma_gunleri,
         EXISTS (SELECT 1 FROM org_units g WHERE g.ust_birim_id IS NULL AND g.tur = 'SIRKET' AND g.yonetici_id = e.id) AS genel_mudur, e.sirket_yoneticisi
  FROM employees e
  LEFT JOIN LATERAL (SELECT unit_id FROM unit_memberships WHERE employee_id = e.id AND bitis IS NULL ORDER BY baslangic DESC LIMIT 1) m ON true
  LEFT JOIN org_units u ON u.id = m.unit_id
  WHERE e.aktif AND e.imha_zamani IS NULL AND e.calisma_turu = 'TAM_ZAMANLI'`;

export const shiftRoutes = (db: Db, auth: UserAuthOptions | null): FastifyPluginAsyncZod =>
  async (app) => {
    app.addHook("preHandler", requireUser(db, auth));

    /** Kişinin vardiyasını değiştirebilir mi: birimi kapsamda; kendisi ve genel müdür yalnızca genel müdürce, yönetici yalnızca genel müdür ve yöneticilerce. */
    const canEdit = (u: { employeeId: string; yetki: Parameters<typeof covers>[0] }, p: PersonRow) =>
      (p.id !== u.employeeId || u.yetki.genelMudur) && (!p.genel_mudur || p.id === u.employeeId) && (!p.sirket_yoneticisi || u.yetki.genelMudur) && covers(u.yetki, "MESAI_DUZENLE", p.birim_id);

    app.get(
      "/manage/shift-templates",
      { schema: { tags, summary: "Vardiya şablonları", security, response: { 200: ShiftTemplatesResponse, ...errors } } },
      async (req) => {
        const u = req.authUser!;
        if (!hasAny(u.yetki, "MESAI_DUZENLE") && !hasAny(u.yetki, "PERSONEL_GORUNTULE")) throw new HttpError(403, "Vardiyaları görme yetkin yok");
        return { sablonlar: await queryRows<ShiftTemplate>(db, sql`${templateSelect} ORDER BY aktif DESC, baslangic, ad`) };
      },
    );

    app.post(
      "/manage/shift-templates",
      { schema: { tags, summary: "Vardiya şablonu ekle (MESAI_DUZENLE)", security, body: ShiftTemplateCreate, response: { 201: ShiftTemplate, ...errors } } },
      async (req, reply) => {
        const u = req.authUser!;
        if (!hasAny(u.yetki, "MESAI_DUZENLE")) throw new HttpError(403, "Vardiya şablonlarını yalnızca mesai düzenleme yetkisi olan yönetir");
        const b = req.body;
        checkTemplate(b.baslangic, b.bitis);
        const t = await db.transaction(async (tx) => {
          const res = await tx.execute<ShiftTemplate>(sql`
            INSERT INTO shift_templates (ad, baslangic, bitis) VALUES (${b.ad}, ${b.baslangic}::time, ${b.bitis}::time)
            ON CONFLICT (sirket_id, ad) DO NOTHING
            RETURNING id, ad, to_char(baslangic, 'HH24:MI') AS baslangic, to_char(bitis, 'HH24:MI') AS bitis, aktif`);
          const row = res.rows[0];
          if (!row) throw new HttpError(409, "Bu adla bir vardiya şablonu var");
          await audit(tx, u.employeeId, "VARDIYA_SABLONU_EKLE", `shift_template:${row.id}`, b);
          return row;
        });
        return reply.code(201).send(t);
      },
    );

    app.patch(
      "/manage/shift-templates/:id",
      {
        schema: {
          tags,
          summary: "Vardiya şablonunu değiştir (MESAI_DUZENLE)",
          description:
            "Saat değişikliği bu şablonun atandığı bütün günleri etkiler; geçmiş günler yeniden hesaplanır. Şablon yetki kapsamı " +
            "dışındaki birimlerde de atanmışsa saatleri yalnızca şirket genelinde MESAI_DUZENLE yetkisi olan değiştirir (403). " +
            "Pasif şablon yeni atamada seçilemez.",
          security,
          params: ShiftTemplateParams,
          body: ShiftTemplateUpdate,
          response: { 200: ShiftTemplate, ...errors },
        },
      },
      async (req) => {
        const u = req.authUser!;
        if (!hasAny(u.yetki, "MESAI_DUZENLE")) throw new HttpError(403, "Vardiya şablonlarını yalnızca mesai düzenleme yetkisi olan yönetir");
        const [o] = await queryRows<ShiftTemplate>(db, sql`${templateSelect} WHERE id = ${req.params.id}`);
        if (!o) throw new HttpError(404, "Vardiya şablonu bulunamadı");
        const b = req.body;
        const saatDegisti = (b.baslangic !== undefined && b.baslangic !== o.baslangic) || (b.bitis !== undefined && b.bitis !== o.bitis);
        checkTemplate(b.baslangic ?? o.baslangic, b.bitis ?? o.bitis);
        const kapsam = u.yetki.yetkiler.get("MESAI_DUZENLE");
        if (saatDegisti && !kapsam?.sirket) {
          // Atandığı günde kişinin birimi kapsam dışındaysa (ya da birimi yoksa) şablon paylaşılıyordur.
          const [disarida] = await queryRows<{ n: number }>(
            db,
            sql`SELECT count(*)::int AS n FROM shift_assignments a
                LEFT JOIN LATERAL (SELECT unit_id FROM unit_memberships m
                                   WHERE m.employee_id = a.employee_id AND m.baslangic <= a.tarih AND (m.bitis IS NULL OR m.bitis > a.tarih)
                                   ORDER BY m.baslangic DESC LIMIT 1) m ON true
                WHERE a.shift_id = ${o.id}
                  AND (m.unit_id IS NULL OR NOT (m.unit_id = ANY(${sql.param([...(kapsam?.birimler ?? [])])}::uuid[])))`,
          );
          if (disarida!.n > 0) {
            throw new HttpError(403, "Bu şablon yetki kapsamın dışındaki birimlerde de kullanılıyor; saatlerini şirket genelinde mesai düzenleme yetkisi olan değiştirir");
          }
        }
        return db.transaction(async (tx) => {
          if (b.ad !== undefined && b.ad !== o.ad) {
            const { rowCount } = await tx.execute(sql`SELECT 1 FROM shift_templates WHERE ad = ${b.ad} AND id <> ${o.id}`);
            if (rowCount) throw new HttpError(409, "Bu adla bir vardiya şablonu var");
          }
          const res = await tx.execute<ShiftTemplate>(sql`
            UPDATE shift_templates SET ad = ${b.ad ?? o.ad}, baslangic = ${b.baslangic ?? o.baslangic}::time,
              bitis = ${b.bitis ?? o.bitis}::time, aktif = ${b.aktif ?? o.aktif}
            WHERE id = ${o.id}
            RETURNING id, ad, to_char(baslangic, 'HH24:MI') AS baslangic, to_char(bitis, 'HH24:MI') AS bitis, aktif`);
          if (saatDegisti) {
            // Bu şablonla çalışılmış (kapanmış) günler yeniden hesaplanır.
            await tx.execute(sql`
              INSERT INTO recompute_queue (employee_id, is_gunu)
              SELECT a.employee_id, a.tarih FROM shift_assignments a
              JOIN daily_summaries s ON s.employee_id = a.employee_id AND s.is_gunu = a.tarih
              WHERE a.shift_id = ${o.id}
              ON CONFLICT (employee_id, is_gunu) DO UPDATE SET ${REQUEUE}`);
          }
          await audit(tx, u.employeeId, "VARDIYA_SABLONU_DUZENLE", `shift_template:${o.id}`, { onceki: o, degisiklik: b });
          return res.rows[0]!;
        });
      },
    );

    app.get(
      "/manage/shifts",
      {
        schema: {
          tags,
          summary: "Vardiya çizelgesi: kişiler ve günlük atamaları",
          description: "PERSONEL_GORUNTULE ya da MESAI_DUZENLE kapsamındaki aktif personel. `duzenleyebilir`: MESAI_DUZENLE kapsamı.",
          security,
          querystring: ShiftScheduleQuery,
          response: { 200: ShiftScheduleResponse, ...errors },
        },
      },
      async (req) => {
        const u = req.authUser!;
        if (!hasAny(u.yetki, "MESAI_DUZENLE") && !hasAny(u.yetki, "PERSONEL_GORUNTULE")) throw new HttpError(403, "Vardiyaları görme yetkin yok");
        const bugun = businessDayOf(new Date(), u.saatDilimi);
        const [pzt] = await queryRows<{ d: string }>(db, sql`SELECT date_trunc('week', ${bugun}::date)::date::text AS d`);
        const from = req.query.from ?? pzt!.d;
        const gunler = Array.from({ length: req.query.gun }, (_, i) => addDays(from, i));
        const to = gunler[gunler.length - 1]!;
        const kisiler = (await queryRows<PersonRow>(db, sql`${personSelect} ORDER BY u.ad NULLS LAST, lower(coalesce(e.ad_soyad, e.crm_personel_id))`)).filter(
          (p) => p.id === u.employeeId || covers(u.yetki, "PERSONEL_GORUNTULE", p.birim_id) || covers(u.yetki, "MESAI_DUZENLE", p.birim_id),
        );
        const atamalar = await queryRows<{ employee_id: string; tarih: string; shift_id: string | null }>(
          db,
          sql`SELECT employee_id, tarih::text, shift_id FROM shift_assignments
              WHERE employee_id = ANY(${sql.param(kisiler.map((k) => k.id))}::uuid[]) AND tarih BETWEEN ${from}::date AND ${to}::date
              ORDER BY tarih`,
        );
        return {
          gunler,
          kisiler: kisiler.map((p) => ({
            employee_id: p.id,
            crm_personel_id: p.crm_personel_id,
            ad_soyad: p.ad_soyad,
            birim: p.birim,
            esnek_mesai: p.esnek_mesai,
            mesai_baslangic: p.mesai_baslangic,
            mesai_bitis: p.mesai_bitis,
            calisma_gunleri: p.calisma_gunleri,
            atamalar: atamalar.filter((a) => a.employee_id === p.id).map((a) => ({ tarih: a.tarih, shift_id: a.shift_id })),
            duzenleyebilir: canEdit(u, p),
          })),
        };
      },
    );

    app.put(
      "/manage/shifts",
      {
        schema: {
          tags,
          summary: "Vardiya ata, vardiya izni ver ya da atamayı kaldır (MESAI_DUZENLE)",
          description:
            "Seçilen kişilerin seçilen günlerine aynı işlem uygulanır; hepsi ya da hiçbiri. Kapanmış günler yeniden hesaplanır. " +
            "Onaylı izinlerin düşülen günü değişmez (izin, talep anındaki takvimle hesaplanır).",
          security,
          body: ShiftAssign,
          response: { 200: ShiftAssignResponse, ...errors },
        },
      },
      async (req) => {
        const u = req.authUser!;
        const b = req.body;
        const ids = [...new Set(b.employee_ids)];
        const tarihler = [...new Set(b.tarihler)].sort();
        const kisiler = await queryRows<PersonRow>(db, sql`${personSelect} AND e.id = ANY(${sql.param(ids)}::uuid[])`);
        if (kisiler.length !== ids.length) {
          const serbest = await queryRows<{ ad: string }>(
            db,
            sql`SELECT coalesce(ad_soyad, crm_personel_id) AS ad FROM employees
                WHERE id = ANY(${sql.param(ids)}::uuid[]) AND calisma_turu <> 'TAM_ZAMANLI'`,
          );
          if (serbest.length) throw new HttpError(400, `Serbest uzmana ve pazarlamacıya vardiya atanmaz: ${serbest.map((k) => k.ad).join(", ")}`);
          throw new HttpError(404, "Çalışan bulunamadı");
        }
        for (const p of kisiler) if (!canEdit(u, p)) throw new HttpError(403, `${p.ad_soyad ?? p.crm_personel_id}: vardiyasını değiştirme yetkin yok`);
        if (b.islem === "VARDIYA") {
          const [t] = await queryRows<ShiftTemplate>(db, sql`${templateSelect} WHERE id = ${b.shift_id!}`);
          if (!t) throw new HttpError(404, "Vardiya şablonu bulunamadı");
          if (!t.aktif) throw new HttpError(409, "Pasif vardiya şablonu atanamaz");
        }
        const degisen = await db.transaction(async (tx) => {
          let n = 0;
          for (const p of kisiler) {
            const res =
              b.islem === "VARSAYILAN"
                ? await tx.execute(sql`DELETE FROM shift_assignments WHERE employee_id = ${p.id} AND tarih = ANY(${sql.param(tarihler)}::date[])`)
                : await tx.execute(sql`
                    INSERT INTO shift_assignments (employee_id, tarih, shift_id, atayan)
                    SELECT ${p.id}, t, ${b.shift_id ?? null}::uuid, ${u.employeeId} FROM unnest(${sql.param(tarihler)}::date[]) AS t
                    ON CONFLICT (employee_id, tarih) DO UPDATE SET shift_id = EXCLUDED.shift_id, atayan = EXCLUDED.atayan, zaman = now()
                    WHERE shift_assignments.shift_id IS DISTINCT FROM EXCLUDED.shift_id`);
            n += res.rowCount ?? 0;
            const bugun = businessDayOf(new Date(), p.saat_dilimi);
            await enqueueDates(tx, p.id, tarihler.filter((t) => t < bugun));
          }
          await audit(tx, u.employeeId, "VARDIYA_ATAMA", `employees:${kisiler.length}`, {
            islem: b.islem,
            shift_id: b.shift_id ?? null,
            kisiler: ids,
            tarihler,
          });
          return n;
        });
        return { degisen };
      },
    );
  };
