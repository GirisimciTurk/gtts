/**
 * Yönetim uçları: cihazlar ve ofisler. Yalnızca SISTEM_YONETICISI rolü (CRM token'ındaki `roller`).
 * Şartname v2 → Roller → Sistem yöneticisi: kişi verisine (süreler, olaylar) erişim yoktur; cihaz
 * listesinde yalnızca cihazın sahibinin adı görünür. Her değişiklik audit_log'a yazılır.
 * Cihazı devre dışı bırakmak sertifikasını anında geçersiz kılar (bkz. agent-auth).
 */
import { sql } from "drizzle-orm";
import { z } from "zod";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import {
  AdminDeviceParams,
  AdminDevicesResponse,
  AdminOffice,
  AdminOfficeParams,
  AdminOfficeUpsert,
  AdminOfficesResponse,
  DisableDeviceRequest,
  ErrorResponse,
} from "@gtts/api";
import { queryRows, type Db } from "../db/client.js";
import { requireUser, type UserAuthOptions } from "../auth/user-token.js";
import { HttpError } from "../http-error.js";

const errors = { 400: ErrorResponse, 401: ErrorResponse, 403: ErrorResponse, 404: ErrorResponse, 503: ErrorResponse };
const security = [{ crmKullanici: [] }];
const iso = (d: Date | null) => d?.toISOString() ?? null;

async function audit(db: Db, yapan: string, islem: string, hedef: string, ayrinti: unknown) {
  await db.execute(sql`INSERT INTO audit_log (yapan, islem, hedef, ayrinti) VALUES (${yapan}, ${islem}, ${hedef}, ${JSON.stringify(ayrinti)}::jsonb)`);
}

export const adminRoutes = (db: Db, auth: UserAuthOptions | null): FastifyPluginAsyncZod =>
  async (app) => {
    app.addHook("preHandler", requireUser(db, auth));
    app.addHook("preHandler", async (req) => {
      if (!req.authUser?.roller.has("SISTEM_YONETICISI")) throw new HttpError(403, "Bu işlem için sistem yöneticisi rolü gerekli");
    });

    app.get(
      "/admin/devices",
      { schema: { tags: ["yönetim"], summary: "Kayıtlı cihazlar", security, response: { 200: AdminDevicesResponse, ...errors } } },
      async () => {
        const rows = await queryRows<{
          id: string; crm_personel_id: string; ad_soyad: string | null; platform: "windows" | "macos" | "linux";
          sahiplik: "SIRKET" | "KISISEL"; cihaz_adi: string | null; ofis_kodu: string | null; kayit_zamani: Date;
          sertifika_bitis: Date | null; aktif: boolean; devre_disi_zamani: Date | null; devre_disi_gerekce: string | null;
        }>(
          db,
          sql`SELECT d.id, e.crm_personel_id, e.ad_soyad, d.platform, d.sahiplik, d.cihaz_adi, o.kod AS ofis_kodu,
                     d.kayit_zamani, d.sertifika_bitis, d.aktif, d.devre_disi_zamani, d.devre_disi_gerekce
              FROM devices d JOIN employees e ON e.id = d.employee_id LEFT JOIN offices o ON o.id = d.office_id
              ORDER BY d.aktif DESC, e.ad_soyad NULLS LAST, d.kayit_zamani DESC`,
        );
        return {
          cihazlar: rows.map((r) => ({
            id: r.id,
            sahip: { crm_personel_id: r.crm_personel_id, ad_soyad: r.ad_soyad },
            platform: r.platform,
            sahiplik: r.sahiplik,
            cihaz_adi: r.cihaz_adi,
            ofis_kodu: r.ofis_kodu,
            kayit_zamani: r.kayit_zamani.toISOString(),
            sertifika_bitis: iso(r.sertifika_bitis),
            aktif: r.aktif,
            devre_disi_zamani: iso(r.devre_disi_zamani),
            devre_disi_gerekce: r.devre_disi_gerekce,
          })),
        };
      },
    );

    app.post(
      "/admin/devices/:id/disable",
      {
        schema: {
          tags: ["yönetim"],
          summary: "Cihazı devre dışı bırakır; sertifikası anında geçersiz olur",
          security,
          params: AdminDeviceParams,
          body: DisableDeviceRequest,
          response: { 204: z.null(), ...errors },
        },
      },
      async (req, reply) => {
        const res = await db.execute(sql`
          UPDATE devices SET aktif = false, devre_disi_zamani = now(), devre_disi_gerekce = ${req.body.gerekce}
          WHERE id = ${req.params.id}`);
        if (!res.rowCount) throw new HttpError(404, "Cihaz bulunamadı");
        await audit(db, req.authUser!.employeeId, "CIHAZ_DEVRE_DISI", `device:${req.params.id}`, { gerekce: req.body.gerekce });
        return reply.code(204).send(null);
      },
    );

    app.post(
      "/admin/devices/:id/enable",
      {
        schema: { tags: ["yönetim"], summary: "Devre dışı cihazı yeniden etkinleştirir", security, params: AdminDeviceParams, response: { 204: z.null(), ...errors } },
      },
      async (req, reply) => {
        const res = await db.execute(sql`
          UPDATE devices SET aktif = true, devre_disi_zamani = NULL, devre_disi_gerekce = NULL WHERE id = ${req.params.id}`);
        if (!res.rowCount) throw new HttpError(404, "Cihaz bulunamadı");
        await audit(db, req.authUser!.employeeId, "CIHAZ_ETKIN", `device:${req.params.id}`, {});
        return reply.code(204).send(null);
      },
    );

    app.get(
      "/admin/offices",
      { schema: { tags: ["yönetim"], summary: "Ofisler", security, response: { 200: AdminOfficesResponse, ...errors } } },
      async () => {
        const rows = await queryRows<AdminOffice & { macs: string[] }>(
          db,
          sql`SELECT o.kod, o.ad, o.tur, o.ag_gecidi_maclari::text[] AS macs, to_char(o.ogle_baslangic, 'HH24:MI') AS ogle_baslangic,
                     to_char(o.ogle_bitis, 'HH24:MI') AS ogle_bitis, o.saat_dilimi, e.crm_personel_id AS mudur_crm_personel_id
              FROM offices o LEFT JOIN employees e ON e.id = o.mudur_id
              WHERE o.kod IS NOT NULL ORDER BY o.kod`,
        );
        return { ofisler: rows.map(({ macs, ...o }) => ({ ...o, ag_gecidi_maclari: macs })) };
      },
    );

    app.put(
      "/admin/offices/:kod",
      {
        schema: {
          tags: ["yönetim"],
          summary: "Ofis ekler ya da günceller (kod ile; personel kartındaki ofis bu kodla eşlenir)",
          security,
          params: AdminOfficeParams,
          body: AdminOfficeUpsert,
          response: { 200: AdminOffice, ...errors },
        },
      },
      async (req) => {
        const b = req.body;
        try {
          new Intl.DateTimeFormat("en", { timeZone: b.saat_dilimi });
        } catch {
          throw new HttpError(400, `Geçersiz saat dilimi: ${b.saat_dilimi}`);
        }
        if ((b.ogle_baslangic === null) !== (b.ogle_bitis === null)) throw new HttpError(400, "Öğle arası başlangıcı ve bitişi birlikte verilmeli");
        let mudurId: string | null = null;
        if (b.mudur_crm_personel_id) {
          const [m] = await queryRows<{ id: string }>(db, sql`SELECT id FROM employees WHERE crm_personel_id = ${b.mudur_crm_personel_id}`);
          if (!m) throw new HttpError(400, `Ofis müdürü bulunamadı: ${b.mudur_crm_personel_id}`);
          mudurId = m.id;
        }
        const macs = b.ag_gecidi_maclari.map((m) => m.toLowerCase());
        await db.execute(sql`
          INSERT INTO offices (kod, ad, tur, ag_gecidi_maclari, ogle_baslangic, ogle_bitis, saat_dilimi, mudur_id)
          VALUES (${req.params.kod}, ${b.ad}, ${b.tur}, ${sql.param(macs)}::macaddr[], ${b.ogle_baslangic}::time, ${b.ogle_bitis}::time,
                  ${b.saat_dilimi}, ${mudurId})
          ON CONFLICT (kod) DO UPDATE SET ad = EXCLUDED.ad, tur = EXCLUDED.tur, ag_gecidi_maclari = EXCLUDED.ag_gecidi_maclari,
            ogle_baslangic = EXCLUDED.ogle_baslangic, ogle_bitis = EXCLUDED.ogle_bitis, saat_dilimi = EXCLUDED.saat_dilimi,
            mudur_id = EXCLUDED.mudur_id`);
        await audit(db, req.authUser!.employeeId, "OFIS_KAYDET", `office:${req.params.kod}`, { ...b, ag_gecidi_maclari: macs });
        return { kod: req.params.kod, ...b, ag_gecidi_maclari: macs };
      },
    );
  };
