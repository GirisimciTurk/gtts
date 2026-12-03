/**
 * Günlük özetler (GET /summaries) ve dakika düzeyinde zaman çizelgesi (GET /employees/{id}/timeline/{tarih}).
 * Şartname v2 → Organizasyon hiyerarşisi → Kim neyi görür; Güvenlik → Denetim kaydı.
 *
 * Özetler izleyen bağlamında üç kaynaktan okunur ve her kişi-gün için en geniş izinli görünüm seçilir:
 * `daily_summaries` (RLS: kendisi ve o tarihte yönetici zinciri) → TAM, `mesai_ozetleri` (İK) → MESAI,
 * `gelis_cikis_ozetleri` (ekip arkadaşı, ofis müdürü) → GELIS_CIKIS. Raporlu gün kendisi ve İK
 * dışındakilere IZIN görünür.
 *
 * Zaman çizelgesini kendisi ve o tarihte yönetici zinciri (vekalet dahil) görür; başkası için gerekçe
 * zorunludur ve her çağrı `access_log`'a yazılır (çalışan "verimi kim gördü"de görür). Yetki burada
 * `gtts_yonetir` ile denetlenir, gün uygulama rolüyle Benim günüm'deki gibi hesaplanır (izin kayıtları
 * yöneticiye RLS'de kapalı olduğu için canlı hesaplama izleyen bağlamında eksik kalırdı).
 */
import { sql } from "drizzle-orm";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import {
  ErrorResponse,
  SummariesQuery,
  SummariesResponse,
  TimelineParams,
  TimelineQuery,
  TimelineResponse,
  type DayStatus,
  type SummaryRow,
} from "@gtts/api";
import { queryRows, withViewer, type Db } from "../db/client.js";
import { requireUser, type UserAuthOptions } from "../auth/user-token.js";
import { HttpError } from "../http-error.js";
import { addDays, businessDayOf } from "../compute/tz.js";
import { loadEmployee } from "../compute/recompute.js";
import { subtree } from "../reports/time-by.js";
import { currentDay } from "./me.js";

const errors = { 400: ErrorResponse, 401: ErrorResponse, 403: ErrorResponse, 404: ErrorResponse, 503: ErrorResponse };
const security = [{ crmKullanici: [] }];
const MAX_GUN = 62;

interface Row {
  employee_id: string;
  is_gunu: string;
  gelis: Date | null;
  cikis: Date | null;
  tahmini_cikis: boolean | null;
  ofis: string | null;
  gun_durumu: DayStatus;
  mesai_sn?: number | null;
  net_calisma_sn?: number | null;
  beklenen_sn?: number | null;
  tatil_calismasi_sn?: number | null;
  gunluk_sinir_asildi?: boolean | null;
  aktif_sn?: number | null;
  toplanti_sn?: number | null;
  mola_sn?: number | null;
  saha_sn?: number | null;
  diger_sn?: number | null;
  aciklanmamis_sn?: number | null;
  gorev_orani?: string | null;
}

export const summaryRoutes = (db: Db, auth: UserAuthOptions | null): FastifyPluginAsyncZod =>
  async (app) => {
    app.addHook("preHandler", requireUser(db, auth));

    app.get(
      "/summaries",
      {
        schema: {
          tags: ["ekip"],
          summary: "Günlük özetler: görebildiği kişilerin kapanmış günleri",
          description:
            "Kendisi ve yönetici zinciri bütün süreleri (TAM), İK mesai toplamlarını (MESAI), ekip arkadaşı ve ofis müdürü " +
            "yalnızca geliş-çıkışı (GELIS_CIKIS) görür; başka ekipler hiç görünmez. Aralık en fazla 62 gün. " +
            "Süren gün için /presence/live.",
          security,
          querystring: SummariesQuery,
          response: { 200: SummariesResponse, ...errors },
        },
      },
      async (req) => {
        const user = req.authUser!;
        const { from, to, ekip, employee_id } = req.query;
        if (to < from) throw new HttpError(400, "Bitiş başlangıçtan önce olamaz");
        if (addDays(from, MAX_GUN - 1) < to) throw new HttpError(400, "Aralık en fazla 62 gün olabilir");

        const filters = [sql`s.is_gunu BETWEEN ${from}::date AND ${to}::date`];
        if (employee_id) filters.push(sql`s.employee_id = ${employee_id}`);
        if (ekip) {
          const [unit] = await queryRows<{ id: string }>(db, sql`SELECT id FROM org_units WHERE crm_birim_id = ${ekip}`);
          if (!unit) throw new HttpError(404, "Ekip bulunamadı");
          const units = await subtree(db, unit.id);
          // Gün gün: kişi o gün bu birimlerden birinin üyesiyse.
          filters.push(sql`EXISTS (
            SELECT 1 FROM unit_memberships m WHERE m.employee_id = s.employee_id AND m.unit_id = ANY(${sql.param(units)}::uuid[])
              AND m.baslangic <= s.is_gunu AND (m.bitis IS NULL OR m.bitis > s.is_gunu))`);
        }
        const where = sql.join(filters, sql` AND `);
        const ik = user.roller.has("IK");

        const { tam, mesai, gelisCikis, people } = await withViewer(db, { employeeId: user.employeeId, ik }, async (v) => {
          const tam = await queryRows<Row>(v, sql`
            SELECT employee_id, is_gunu::text, gelis, cikis, tahmini_cikis, ofis, gun_durumu, mesai_sn, net_calisma_sn,
                   beklenen_sn, tatil_calismasi_sn, gunluk_sinir_asildi, aktif_sn, toplanti_sn, mola_sn, saha_sn,
                   diger_sn, aciklanmamis_sn, gorev_orani
            FROM daily_summaries s WHERE ${where}`);
          const mesai = ik
            ? await queryRows<Row>(v, sql`
                SELECT employee_id, is_gunu::text, gelis, cikis, tahmini_cikis, ofis, gun_durumu, mesai_sn, net_calisma_sn,
                       beklenen_sn, tatil_calismasi_sn, gunluk_sinir_asildi
                FROM mesai_ozetleri s WHERE ${where}`)
            : [];
          const gelisCikis = await queryRows<Row>(v, sql`
            SELECT employee_id, is_gunu::text, gelis, cikis, tahmini_cikis, ofis, gun_durumu
            FROM gelis_cikis_ozetleri s WHERE ${where}`);
          const ids = [...new Set([...tam, ...mesai, ...gelisCikis].map((r) => r.employee_id))];
          const people = await queryRows<{ id: string; crm_personel_id: string; ad_soyad: string | null }>(
            v,
            sql`SELECT id, crm_personel_id, ad_soyad FROM employees WHERE id = ANY(${sql.param(ids)}::uuid[])`,
          );
          return { tam, mesai, gelisCikis, people };
        });

        const key = (r: Row) => `${r.employee_id}/${r.is_gunu}`;
        const chosen = new Map<string, { row: Row; gorunum: SummaryRow["gorunum"] }>();
        for (const r of gelisCikis) chosen.set(key(r), { row: r, gorunum: "GELIS_CIKIS" });
        for (const r of mesai) chosen.set(key(r), { row: r, gorunum: "MESAI" });
        for (const r of tam) chosen.set(key(r), { row: r, gorunum: "TAM" });

        const person = new Map(people.map((p) => [p.id, p]));
        const ozetler = [...chosen.values()].map(({ row: r, gorunum }): SummaryRow => {
          const p = person.get(r.employee_id)!;
          const tamGorur = gorunum === "TAM";
          const mesaiGorur = gorunum !== "GELIS_CIKIS";
          // Raporlu gün (özel nitelikli) yalnızca kendisine ve İK'ya.
          const raporluGorur = r.employee_id === user.employeeId || (ik && mesaiGorur);
          return {
            calisan: { employee_id: r.employee_id, crm_personel_id: p.crm_personel_id, ad_soyad: p.ad_soyad },
            tarih: r.is_gunu,
            gorunum,
            gun_durumu: r.gun_durumu === "RAPORLU" && !raporluGorur ? "IZIN" : r.gun_durumu,
            gelis: r.gelis?.toISOString() ?? null,
            cikis: r.cikis?.toISOString() ?? null,
            tahmini_cikis: r.tahmini_cikis ?? false,
            ofis: r.ofis,
            mesai_sn: mesaiGorur ? (r.mesai_sn ?? null) : null,
            net_calisma_sn: mesaiGorur ? (r.net_calisma_sn ?? null) : null,
            beklenen_sn: mesaiGorur ? (r.beklenen_sn ?? null) : null,
            tatil_calismasi_sn: mesaiGorur ? (r.tatil_calismasi_sn ?? null) : null,
            gunluk_sinir_asildi: mesaiGorur ? (r.gunluk_sinir_asildi ?? null) : null,
            aktif_sn: tamGorur ? (r.aktif_sn ?? null) : null,
            toplanti_sn: tamGorur ? (r.toplanti_sn ?? null) : null,
            mola_sn: tamGorur ? (r.mola_sn ?? null) : null,
            saha_sn: tamGorur ? (r.saha_sn ?? null) : null,
            diger_sn: tamGorur ? (r.diger_sn ?? 0) : null,
            aciklanmamis_sn: tamGorur ? (r.aciklanmamis_sn ?? null) : null,
            gorev_orani: tamGorur && r.gorev_orani != null ? Number(r.gorev_orani) : null,
          };
        });
        ozetler.sort(
          (a, b) =>
            (a.calisan.ad_soyad ?? a.calisan.crm_personel_id).localeCompare(b.calisan.ad_soyad ?? b.calisan.crm_personel_id, "tr") ||
            a.calisan.employee_id.localeCompare(b.calisan.employee_id) ||
            a.tarih.localeCompare(b.tarih),
        );
        return { ozetler };
      },
    );

    app.get(
      "/employees/:id/timeline/:tarih",
      {
        schema: {
          tags: ["ekip"],
          summary: "Dakika düzeyinde zaman çizelgesi (gerekçeyle, erişim kaydına yazılarak)",
          description:
            "Yalnızca o tarihte çalışanın yönetici zinciri (vekalet dahil); kendisi için /me/day. Gerekçe zorunludur ve her çağrı " +
            "çalışanın erişim kaydına (GET /me/access-log) yazılır. Gün kapanmadıysa o ana kadar hesaplanır.",
          security,
          params: TimelineParams,
          querystring: TimelineQuery,
          response: { 200: TimelineResponse, ...errors },
        },
      },
      async (req) => {
        const user = req.authUser!;
        const { id, tarih } = req.params;
        const now = new Date();
        const [emp] = await queryRows<{ id: string; crm_personel_id: string; ad_soyad: string | null; saat_dilimi: string }>(
          db,
          sql`SELECT id, crm_personel_id, ad_soyad, saat_dilimi FROM employees WHERE id = ${id}`,
        );
        if (!emp) throw new HttpError(404, "Çalışan bulunamadı");
        if (tarih > businessDayOf(now, emp.saat_dilimi)) throw new HttpError(400, "Gelecek bir gün sorgulanamaz");
        const self = id === user.employeeId;
        if (!self) {
          const [r] = await queryRows<{ ok: boolean }>(db, sql`SELECT gtts_yonetir(${user.employeeId}::uuid, ${id}::uuid, ${tarih}::date) AS ok`);
          if (!r?.ok) throw new HttpError(403, "Bu çalışanın zaman çizelgesini görme yetkin yok");
          await db.execute(sql`
            INSERT INTO access_log (goruntuleyen, hedef_employee, kapsam, gerekce)
            VALUES (${user.employeeId}, ${id}, ${`ZAMAN_CIZELGESI:${tarih}`}, ${req.query.gerekce})`);
        }
        const gun = await currentDay(db, (await loadEmployee(db, id))!, tarih, now);
        const taskIds = [...new Set(gun.zaman_cizelgesi.map((e) => e.task_id).filter((t): t is string => t !== null))];
        const gorevler = await queryRows<{ id: string; baslik: string }>(
          db,
          sql`SELECT id, baslik FROM tasks WHERE id = ANY(${sql.param(taskIds)}::uuid[]) ORDER BY baslik`,
        );
        const ozet = gun.ozet;
        if (!self && !user.roller.has("IK") && ozet.gun_durumu === "RAPORLU") ozet.gun_durumu = "IZIN";
        return {
          calisan: { employee_id: emp.id, crm_personel_id: emp.crm_personel_id, ad_soyad: emp.ad_soyad },
          ozet,
          zaman_cizelgesi: gun.zaman_cizelgesi,
          gorevler,
        };
      },
    );
  };
