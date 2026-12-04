/**
 * Tatil takvimi ve izin türü yönetimi (CRM, İK). Şartname v2 → Resmi tatil takvimi; İzin türleri.
 *
 * - `GET /holidays?yil=&ulke=`: herkes okur (kişi verisi değildir). Türkiye takvimi ilk okunuşta açılır
 *   ve sabit tarihli tatiller hazır gelir; dini bayramlar ve arifeleri (Diyanet takvimi bilinen yıllarda)
 *   onaylanmamış takvime eklenir, onaylanmışta öneri olarak döner. İK'ya onaylanmamış takvimler için
 *   hatırlatma döner.
 * - `PUT /holidays?yil=&ulke=`: yalnızca İK; yılın bütün listesi gönderilir. Listede olmayan tatil
 *   kaldırılır (silinmez, pasif olur). Değişen tarihlerde kapanmış günler yeniden hesaplanır, o tarihi
 *   içeren izinlerin düşülen günü yeniden bulunur (onaylı izinde fark bakiyeye düzeltme olarak yansır).
 *   `onayla` takvimi onaylar. Her değişiklik ve onay denetim kaydına yazılır.
 * - `POST /leave-types`, `PATCH /leave-types/{id}`: yalnızca İK. Birim ve özel nitelik sonradan
 *   değişmez; tür silinmez, pasifleştirilir (yeni talepte seçilemez, geçmiş talepler kalır).
 */
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { z } from "zod";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import {
  ErrorResponse,
  HolidaysPut,
  HolidaysPutResponse,
  HolidaysQuery,
  HolidaysResponse,
  LeaveTypeAdmin,
  LeaveTypeCreate,
  LeaveTypeParams,
  LeaveTypeUpdate,
} from "@gtts/api";
import { queryRows, type Db } from "../db/client.js";
import { requireUser, type AuthUser, type UserAuthOptions } from "../auth/user-token.js";
import { HttpError } from "../http-error.js";
import { audit } from "../audit.js";
import { HALF_DAY_HOLIDAY_START } from "../compute/calendar.js";
import {
  applyHolidayChanges,
  ensureCalendar,
  istanbulYearMonth,
  missingReligious,
  religiousHolidays,
  type HolidayChange,
  type LeaveAdjustment,
} from "../compute/holidays.js";

const errors = { 400: ErrorResponse, 401: ErrorResponse, 403: ErrorResponse, 404: ErrorResponse, 409: ErrorResponse, 503: ErrorResponse };
const security = [{ crmKullanici: [] }];
/** Takvimi kendiliğinden açılacak en ileri yıl (bugünden). */
const MAX_YEARS_AHEAD = 2;

type Kapsam = "TAM" | "OGLEDEN_SONRA";
type Tur = "RESMI" | "SIRKET";

type HolidayRow = {
  id: string;
  tarih: string;
  ad: string;
  kapsam: Kapsam;
  baslangic_saati: string | null;
  tur: Tur;
  office_id: number | null;
  ofis_kodu: string | null;
  aktif: boolean;
  onaylayan: string | null;
};

const isHr = (u: AuthUser) => u.roller.has("IK");
const hhmm = (t: string | null) => t?.slice(0, 5) ?? null;
const keyOf = (tarih: string, officeId: number | null, ad: string) => `${tarih}|${officeId ?? 0}|${ad}`;

function isUniqueViolation(err: unknown): boolean {
  let e: unknown = err;
  while (e && typeof e === "object") {
    if ((e as { code?: string }).code === "23505") return true;
    e = (e as { cause?: unknown }).cause;
  }
  return false;
}

async function holidayRows(db: Pick<Db, "execute">, yil: number, ulke: string): Promise<HolidayRow[]> {
  const { rows } = await db.execute<HolidayRow>(sql`
    SELECT h.id, h.tarih::text AS tarih, h.ad, h.kapsam, h.baslangic_saati::text AS baslangic_saati, h.tur,
           h.office_id, o.kod AS ofis_kodu, h.aktif, h.onaylayan
    FROM holidays h LEFT JOIN offices o ON o.id = h.office_id
    WHERE h.ulke = ${ulke} AND h.tarih >= make_date(${yil}, 1, 1) AND h.tarih < make_date(${yil} + 1, 1, 1)
    ORDER BY h.tarih, h.office_id NULLS FIRST, h.ad`);
  return rows;
}

async function calendarResponse(db: Db, u: AuthUser, yil: number, ulke: string, now: Date): Promise<z.infer<typeof HolidaysResponse>> {
  const [cal] = await queryRows<{ onaylayan: string | null; onay_zamani: Date | null }>(
    db,
    sql`SELECT onaylayan, onay_zamani FROM holiday_calendars WHERE yil = ${yil} AND ulke = ${ulke}`,
  );
  const tatiller = (await holidayRows(db, yil, ulke))
    .filter((h) => h.aktif)
    .map((h) => ({
      id: h.id,
      tarih: h.tarih,
      ad: h.ad,
      kapsam: h.kapsam,
      baslangic_saati: hhmm(h.baslangic_saati),
      tur: h.tur,
      ofis_kodu: h.ofis_kodu,
      sabit: h.onaylayan === null && h.tur === "RESMI",
    }));
  return {
    takvim: {
      yil,
      ulke,
      onaylandi: !!cal?.onay_zamani,
      onaylayan: cal?.onaylayan ?? null,
      onay_zamani: cal?.onay_zamani?.toISOString() ?? null,
    },
    tatiller,
    oneriler: await missingReligious(db, yil, ulke),
    hatirlatmalar: isHr(u) ? await reminders(db, now) : [],
  };
}

/**
 * Onaylanmamış takvimler: çalışanı olan her ülke için bu yıl, aralıkta gelecek yıl da.
 * Bildirim altyapısı gelene kadar İK'nın takvim ekranında listelenir.
 */
export async function reminders(db: Db, now: Date): Promise<z.infer<typeof HolidaysResponse>["hatirlatmalar"]> {
  const { yil, ay } = istanbulYearMonth(now);
  const yillar = ay === 12 ? [yil, yil + 1] : [yil];
  const rows = await queryRows<{ yil: number; ulke: string }>(
    db,
    sql`SELECT y.yil, u.ulke
        FROM (SELECT 'TR'::text AS ulke UNION SELECT DISTINCT ulke::text FROM employees WHERE aktif) u
        CROSS JOIN unnest(${sql.param(yillar)}::int[]) AS y (yil)
        WHERE NOT EXISTS (SELECT 1 FROM holiday_calendars c
                          WHERE c.yil = y.yil AND c.ulke = u.ulke AND c.onay_zamani IS NOT NULL)
        ORDER BY y.yil, u.ulke`,
  );
  return rows.map((r) => ({
    yil: r.yil,
    ulke: r.ulke,
    mesaj:
      r.ulke === "TR"
        ? religiousHolidays(r.yil).length > 0
          ? `${r.yil} Türkiye tatil takvimi onaylanmadı: dini bayramlar ve arifeleri Diyanet takvimine göre eklendi; kontrol edip takvimi onaylayın`
          : `${r.yil} Türkiye tatil takvimi onaylanmadı: Ramazan ve Kurban bayramlarını (arifeleriyle) girip takvimi onaylayın`
        : `${r.yil} ${r.ulke} tatil takvimi onaylanmadı: tatil günlerini girip takvimi onaylayın`,
  }));
}

export const holidayRoutes = (db: Db, auth: UserAuthOptions | null): FastifyPluginAsyncZod =>
  async (app) => {
    app.addHook("preHandler", requireUser(db, auth));

    /** Sorgudaki yıl ve ülke (varsayılan: bu yıl, izleyenin ülkesi); takvimi gerekirse açar. */
    const resolve = async (u: AuthUser, q: z.infer<typeof HolidaysQuery>, now: Date) => {
      const { yil: buYil } = istanbulYearMonth(now);
      const yil = q.yil ?? buYil;
      let ulke = q.ulke;
      if (!ulke) {
        const [e] = await queryRows<{ ulke: string }>(db, sql`SELECT ulke FROM employees WHERE id = ${u.employeeId}`);
        ulke = e?.ulke ?? "TR";
      }
      if (yil <= buYil + MAX_YEARS_AHEAD) await ensureCalendar(db, yil, ulke);
      return { yil, ulke };
    };

    app.get(
      "/holidays",
      {
        schema: {
          tags: ["izin"],
          summary: "Resmi ve şirket tatil takvimi",
          description:
            "Herkes okur. Türkiye takvimi ilk açılışta sabit tarihli resmi tatillerle gelir; Ramazan ve Kurban bayramları " +
            "arifeleriyle (arife 13:00'ten sonra) Diyanet takvimi bilinen yıllarda onaylanmamış takvime kendiliğinden eklenir, " +
            "onaylanmış takvimde eksikleri `oneriler` olarak döner; diğer yıllarda İK girer. " +
            "İK'ya onaylanmamış takvimler için hatırlatma döner (aralıkta gelecek yıl).",
          security,
          querystring: HolidaysQuery,
          response: { 200: HolidaysResponse, ...errors },
        },
      },
      async (req) => {
        const now = new Date();
        const { yil, ulke } = await resolve(req.authUser!, req.query, now);
        return calendarResponse(db, req.authUser!, yil, ulke, now);
      },
    );

    app.put(
      "/holidays",
      {
        schema: {
          tags: ["izin"],
          summary: "Yılın tatil listesini kaydeder (İK)",
          description:
            "Yılın bütün listesi gönderilir; listede olmayan tatil kaldırılır. Değişen tarihlerde kapanmış günler yeniden hesaplanır " +
            "ve o tarihleri içeren izinlerin düşülen günü güncellenir (onaylı izinde fark bakiyeye düzeltme olarak eklenir). " +
            "`onayla` takvimi onaylar. Değişiklikler denetim kaydına yazılır.",
          security,
          querystring: HolidaysQuery,
          body: HolidaysPut,
          response: { 200: HolidaysPutResponse, ...errors },
        },
      },
      async (req) => {
        const u = req.authUser!;
        if (!isHr(u)) throw new HttpError(403, "Tatil takvimini yalnızca İK değiştirebilir");
        const now = new Date();
        const { yil, ulke } = await resolve(u, req.query, now);
        await ensureCalendar(db, yil, ulke); // ileri bir yıl da kaydedilebilir (onay bu satıra yazılır)

        const kodlar = [...new Set(req.body.tatiller.map((t) => t.ofis_kodu).filter((k): k is string => !!k))];
        const ofisler = new Map(
          (await queryRows<{ id: number; kod: string }>(db, sql`SELECT id, kod FROM offices WHERE kod = ANY(${sql.param(kodlar)}::text[])`)).map(
            (o) => [o.kod, o.id],
          ),
        );
        const istenen = new Map<string, { tarih: string; ad: string; kapsam: Kapsam; saat: string | null; tur: Tur; officeId: number | null; kod: string | null }>();
        for (const t of req.body.tatiller) {
          if (!t.tarih.startsWith(`${yil}-`)) throw new HttpError(400, `${t.tarih}: tarih ${yil} yılında olmalı`);
          if (t.kapsam === "TAM" && t.baslangic_saati) throw new HttpError(400, `${t.tarih}: başlangıç saati yalnızca yarım gün tatilde verilir`);
          const officeId = t.ofis_kodu ? ofisler.get(t.ofis_kodu) : null;
          if (officeId === undefined) throw new HttpError(400, `Ofis bulunamadı: ${t.ofis_kodu}`);
          const key = keyOf(t.tarih, officeId, t.ad);
          if (istenen.has(key)) throw new HttpError(400, `${t.tarih}: "${t.ad}" iki kez yazılmış`);
          const saat = t.kapsam === "OGLEDEN_SONRA" ? (t.baslangic_saati ?? HALF_DAY_HOLIDAY_START) : null;
          istenen.set(key, { tarih: t.tarih, ad: t.ad, kapsam: t.kapsam, saat, tur: t.tur, officeId, kod: t.ofis_kodu ?? null });
        }

        const duzeltilen = await db.transaction(async (tx): Promise<LeaveAdjustment[]> => {
          // Aynı takvime eşzamanlı iki kayıt sırayla işlenir.
          await tx.execute(sql`SELECT 1 FROM holiday_calendars WHERE yil = ${yil} AND ulke = ${ulke} FOR UPDATE`);
          const mevcut = new Map((await holidayRows(tx, yil, ulke)).map((h) => [keyOf(h.tarih, h.office_id, h.ad), h]));
          const changes: HolidayChange[] = [];
          const eklenen: string[] = [];
          const kaldirilan: string[] = [];
          const degisen: string[] = [];
          const etiket = (tarih: string, ad: string, kod: string | null) => `${tarih} ${ad}${kod ? ` (${kod})` : ""}`;

          for (const [key, t] of istenen) {
            const h = mevcut.get(key);
            if (!h) {
              await tx.execute(sql`
                INSERT INTO holidays (id, tarih, ad, kapsam, baslangic_saati, office_id, tur, ulke, onaylayan, degistiren, degisim_zamani)
                VALUES (${randomUUID()}, ${t.tarih}, ${t.ad}, ${t.kapsam}, ${t.saat}, ${t.officeId}, ${t.tur}, ${ulke}, ${u.employeeId},
                        ${u.employeeId}, now())`);
              eklenen.push(etiket(t.tarih, t.ad, t.kod));
            } else if (!h.aktif || h.kapsam !== t.kapsam || hhmm(h.baslangic_saati) !== t.saat || h.tur !== t.tur) {
              await tx.execute(sql`
                UPDATE holidays SET aktif = true, kapsam = ${t.kapsam}, baslangic_saati = ${t.saat}, tur = ${t.tur},
                       degistiren = ${u.employeeId}, degisim_zamani = now()
                WHERE id = ${h.id}`);
              (h.aktif ? degisen : eklenen).push(etiket(t.tarih, t.ad, t.kod));
            } else continue;
            changes.push({ tarih: t.tarih, officeId: t.officeId });
          }
          for (const [key, h] of mevcut) {
            if (!h.aktif || istenen.has(key)) continue;
            await tx.execute(sql`UPDATE holidays SET aktif = false, degistiren = ${u.employeeId}, degisim_zamani = now() WHERE id = ${h.id}`);
            kaldirilan.push(etiket(h.tarih, h.ad, h.ofis_kodu));
            changes.push({ tarih: h.tarih, officeId: h.office_id });
          }

          const adj = await applyHolidayChanges(tx, ulke, changes, u.employeeId);
          if (changes.length > 0) {
            await audit(tx, u.employeeId, "TATIL_TAKVIMI_DEGISIKLIK", `holiday_calendar:${yil}-${ulke}`, {
              eklenen, kaldirilan, degisen, duzeltilen_izin: adj.length,
            });
          }
          if (req.body.onayla) {
            await tx.execute(sql`
              UPDATE holiday_calendars SET onaylayan = ${u.employeeId}, onay_zamani = now() WHERE yil = ${yil} AND ulke = ${ulke}`);
            await audit(tx, u.employeeId, "TATIL_TAKVIMI_ONAY", `holiday_calendar:${yil}-${ulke}`, { tatil_sayisi: istenen.size });
          }
          return adj;
        });
        return { ...(await calendarResponse(db, u, yil, ulke, now)), duzeltilen_izinler: duzeltilen };
      },
    );

    app.post(
      "/leave-types",
      {
        schema: {
          tags: ["izin"],
          summary: "İzin türü ekler (İK)",
          description: "Birim ve özel nitelik sonradan değiştirilemez. Ad etkin türler arasında tekildir.",
          security,
          body: LeaveTypeCreate,
          response: { 201: LeaveTypeAdmin, ...errors },
        },
      },
      async (req, reply) => {
        const u = req.authUser!;
        if (!isHr(u)) throw new HttpError(403, "İzin türlerini yalnızca İK yönetir");
        const b = req.body;
        const row = await db
          .transaction(async (tx) => {
            const { rows } = await tx.execute<z.infer<typeof LeaveTypeAdmin>>(sql`
              INSERT INTO leave_types (ad, birim, bakiyeden_duser, ozel_nitelikli)
              VALUES (${b.ad}, ${b.birim}, ${b.bakiyeden_duser}, ${b.ozel_nitelikli})
              RETURNING id, ad, birim, bakiyeden_duser, ozel_nitelikli, aktif`);
            await audit(tx, u.employeeId, "IZIN_TURU_EKLE", `leave_type:${rows[0]!.id}`, b);
            return rows[0]!;
          })
          .catch((err: unknown) => {
            if (isUniqueViolation(err)) throw new HttpError(409, "Bu adla etkin bir izin türü var");
            throw err;
          });
        return reply.code(201).send(row);
      },
    );

    app.patch(
      "/leave-types/:id",
      {
        schema: {
          tags: ["izin"],
          summary: "İzin türünü değiştirir ya da pasifleştirir (İK)",
          description:
            "Ad, bakiyeden düşme ve etkinlik değişir. Bakiyeden düşme değişikliği yalnızca yeni talepleri etkiler; pasif tür yeni " +
            "talepte seçilemez, geçmiş ve bekleyen talepler kalır.",
          security,
          params: LeaveTypeParams,
          body: LeaveTypeUpdate,
          response: { 200: LeaveTypeAdmin, ...errors },
        },
      },
      async (req) => {
        const u = req.authUser!;
        if (!isHr(u)) throw new HttpError(403, "İzin türlerini yalnızca İK yönetir");
        const b = req.body;
        return db
          .transaction(async (tx) => {
            const { rows: onceki } = await tx.execute<z.infer<typeof LeaveTypeAdmin>>(sql`
              SELECT id, ad, birim, bakiyeden_duser, ozel_nitelikli, aktif FROM leave_types WHERE id = ${req.params.id} FOR UPDATE`);
            const o = onceki[0];
            if (!o) throw new HttpError(404, "İzin türü bulunamadı");
            const { rows } = await tx.execute<z.infer<typeof LeaveTypeAdmin>>(sql`
              UPDATE leave_types SET ad = ${b.ad ?? o.ad}, bakiyeden_duser = ${b.bakiyeden_duser ?? o.bakiyeden_duser},
                     aktif = ${b.aktif ?? o.aktif}
              WHERE id = ${o.id}
              RETURNING id, ad, birim, bakiyeden_duser, ozel_nitelikli, aktif`);
            await audit(tx, u.employeeId, "IZIN_TURU_DEGISTIR", `leave_type:${o.id}`, { onceki: o, degisiklik: b });
            return rows[0]!;
          })
          .catch((err: unknown) => {
            if (isUniqueViolation(err)) throw new HttpError(409, "Bu adla etkin bir izin türü var");
            throw err;
          });
      },
    );
  };
