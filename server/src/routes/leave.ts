/**
 * İzin talepleri ve bakiye (CRM). Şartname v2 → İzin türleri; Yıllık izin bakiyesi; İzin talep ve onay
 * akışı; Raporlu günler; Onay kuyruğu ("İK yalnızca izin ve rapor onayı").
 *
 * - Talebi çalışan kendisi açar. Bakiyeden düşecek gün talep anında hesaplanır: hafta tatili ve resmi
 *   tatil sayılmaz, yarım gün tatil 0,5 sayılır. Yetersiz bakiye talebi engellemez; kalan gösterilir.
 * - Onaylayan: doğrudan yönetici (vekil / üst kademe kuralları, src/approvals/approver.ts); yönetici
 *   zinciri ve İK da karar verebilir. Rapor yöneticiye değil İK'ya gider ve yalnızca İK karar verir.
 * - İptal: onaylı izin başlamadan önce çalışan ya da karar verebilen yönetici, başladıktan sonra yalnızca
 *   İK iptal eder. Bekleyen talebi çalışan her zaman geri çekebilir. İptal edilen onaylı iznin düşülen
 *   günleri bakiyeye düzeltme hareketiyle geri eklenir.
 * - Liste izleyen bağlamında `izin_gorunumu` üzerinden okunur (tür ve not maskeleri veritabanında).
 * - Bakiye: çalışan kendisininkini, İK herkesinkini görür; bakiyeyi yalnızca İK gerekçeyle düzeltir.
 * Her talep, karar, iptal ve düzeltme denetim kaydına yazılır; değişen günler yeniden hesaplanır.
 */
import { sql } from "drizzle-orm";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import {
  DecisionParams,
  DecisionResponse,
  ErrorResponse,
  LeaveBalanceAdjust,
  LeaveBalanceParams,
  LeaveBalanceResponse,
  LeaveCancelRequest,
  LeaveDecisionRequest,
  LeaveRequestCreate,
  LeaveRequestCreated,
  LeaveRequestsQuery,
  LeaveRequestsResponse,
  LeaveTypesResponse,
} from "@gtts/api";
import { z } from "zod";
import { queryRows, withViewer, type Db } from "../db/client.js";
import { requireUser, type AuthUser, type UserAuthOptions } from "../auth/user-token.js";
import { HttpError } from "../http-error.js";
import { audit } from "../audit.js";
import { canDecide, resolveApprover } from "../approvals/approver.js";
import { lunchWindow, loadEmployee, type EmployeeRow } from "../compute/recompute.js";
import { addDays, businessDayOf, businessDayWindow, isoWeekday, localRange, zonedToUtc } from "../compute/tz.js";
import { DEFAULT_WORK_HOURS } from "../compute/collection.js";
import { HALF_DAY_HOLIDAY_START } from "../compute/calendar.js";
import { enqueueDays } from "../compute/queue.js";
import type { Interval } from "../compute/intervals.js";

const errors = { 400: ErrorResponse, 401: ErrorResponse, 403: ErrorResponse, 404: ErrorResponse, 409: ErrorResponse, 503: ErrorResponse };
const security = [{ crmKullanici: [] }];
const MAX_DAYS = 366;
const DAY_MS = 24 * 60 * 60 * 1000;
const round1 = (n: number) => Math.round(n * 10) / 10;

type Durum = "BEKLIYOR" | "ONAYLANDI" | "REDDEDILDI" | "IPTAL";

interface ViewRow {
  id: string;
  employee_id: string;
  crm_personel_id: string;
  ad_soyad: string | null;
  baslangic: Date;
  bitis: Date;
  etkin: boolean;
  durum: Durum | null;
  tur: string | null;
  dusulen_gun: string | null;
  not_metni: string | null;
  karar_gerekcesi: string | null;
  talep_zamani: Date | null;
}

/** Yetki hesabı için talebin maskelenmemiş özeti (uygulama rolüyle okunur, dışarı verilmez). */
interface Meta {
  id: string;
  employee_id: string;
  baslangic: Date;
  bitis: Date;
  durum: Durum;
  ozel: boolean;
  dusulen_gun: string | null;
  saat_dilimi: string;
}

const viewSelect = sql`
  SELECT v.id, v.employee_id, e.crm_personel_id, e.ad_soyad, v.baslangic, v.bitis, v.etkin, v.durum, v.tur, v.dusulen_gun,
         v.not_metni, v.karar_gerekcesi, v.talep_zamani
  FROM izin_gorunumu v JOIN employees e ON e.id = v.employee_id`;

async function loadMeta(db: Db, ids: readonly string[]): Promise<Map<string, Meta>> {
  if (ids.length === 0) return new Map();
  const rows = await queryRows<Meta>(
    db,
    sql`SELECT r.id, r.employee_id, r.baslangic, r.bitis, r.durum, t.ozel_nitelikli AS ozel, r.dusulen_gun, e.saat_dilimi
        FROM leave_requests r JOIN leave_types t ON t.id = r.leave_type_id JOIN employees e ON e.id = r.employee_id
        WHERE r.id = ANY(${sql.param([...ids])}::uuid[])`,
  );
  return new Map(rows.map((r) => [r.id, r]));
}

/** İşlemi yapan: CRM kullanıcısı ya da (ajan üzerinden) çalışanın kendisi. */
export interface Actor {
  employeeId: string;
  hr: boolean;
}
const isHr = (u: Actor) => u.hr;
const actorOf = (u: AuthUser): Actor => ({ employeeId: u.employeeId, hr: u.roller.has("IK") });
const dayOf = (m: Meta) => businessDayOf(m.baslangic, m.saat_dilimi);

async function mayDecide(db: Db, u: Actor, m: Meta): Promise<boolean> {
  if (m.durum !== "BEKLIYOR" || m.employee_id === u.employeeId) return false;
  if (m.ozel) return isHr(u);
  return isHr(u) || (await canDecide(db, u.employeeId, m.employee_id, dayOf(m)));
}

async function mayCancel(db: Db, u: Actor, m: Meta, now: Date): Promise<boolean> {
  if (isHr(u) && m.durum !== "REDDEDILDI" && m.durum !== "IPTAL") return true;
  if (m.durum === "BEKLIYOR") return m.employee_id === u.employeeId;
  if (m.durum !== "ONAYLANDI" || m.baslangic <= now) return false;
  return m.employee_id === u.employeeId || (!m.ozel && (await canDecide(db, u.employeeId, m.employee_id, dayOf(m))));
}

/** Kuyrukta görünür mü: rapor İK'nın, diğerleri hesaplanan onaylayanın kuyruğundadır. */
async function inQueue(db: Db, u: Actor, m: Meta): Promise<boolean> {
  if (m.durum !== "BEKLIYOR" || m.employee_id === u.employeeId) return false;
  return m.ozel ? isHr(u) : (await resolveApprover(db, m.employee_id, dayOf(m))) === u.employeeId;
}

/** İzinli sayılan her iş gününü yeniden hesaplama kuyruğuna yazar. */
async function enqueueRange(db: Pick<Db, "execute">, employeeId: string, a: Date, b: Date): Promise<void> {
  const times: Date[] = [];
  for (let t = a.getTime(); t < b.getTime() && times.length <= MAX_DAYS + 1; t += DAY_MS) times.push(new Date(t));
  times.push(new Date(b.getTime() - 1));
  await enqueueDays(db, employeeId, times);
}

export async function leaveBalance(db: Db, employeeId: string) {
  const rows = await queryRows<{ hareket: "HAK_EDIS" | "KULLANIM" | "DUZELTME"; gun: string; zaman: Date; gerekce: string | null }>(
    db,
    sql`SELECT hareket, gun, zaman, gerekce FROM leave_balances WHERE employee_id = ${employeeId} ORDER BY zaman DESC, id DESC`,
  );
  const hareketler = rows.map((r) => ({ hareket: r.hareket, gun: Number(r.gun), zaman: r.zaman.toISOString(), gerekce: r.gerekce }));
  const bakiye = hareketler.reduce((s, h) => s + (h.hareket === "KULLANIM" ? -h.gun : h.gun), 0);
  return { bakiye_gun: round1(bakiye), hareketler };
}

/** Bir günün bakiyeden düşülecek payı: çalışma günü değilse ya da tam gün tatilse 0, yarım gün tatilse 0,5. */
async function workdayShares(db: Db, emp: EmployeeRow, ilk: string, son: string): Promise<Map<string, number>> {
  const holidays = await queryRows<{ tarih: string; kapsam: "TAM" | "OGLEDEN_SONRA" }>(
    db,
    sql`SELECT tarih::text, kapsam FROM holidays
        WHERE tarih BETWEEN ${ilk}::date AND ${son}::date AND ulke = ${emp.ulke}
          AND (office_id IS NULL OR office_id IS NOT DISTINCT FROM ${emp.officeId})`,
  );
  const byDay = new Map<string, "TAM" | "OGLEDEN_SONRA">();
  for (const h of holidays) if (byDay.get(h.tarih) !== "TAM") byDay.set(h.tarih, h.kapsam);
  const out = new Map<string, number>();
  for (let d = ilk; d <= son; d = addDays(d, 1)) {
    const h = byDay.get(d);
    out.set(d, !emp.calismaGunleri.includes(isoWeekday(d)) || h === "TAM" ? 0 : h === "OGLEDEN_SONRA" ? 0.5 : 1);
  }
  return out;
}

/** Talebi doğrular ve yazar; aynı kimlik tekrar gelirse false döner (kayıt değişmez). */
export async function submitLeave(db: Db, employeeId: string, b: z.infer<typeof LeaveRequestCreate>): Promise<boolean> {
  const now = new Date();
  const emp = await loadEmployee(db, employeeId);
  if (!emp) throw new HttpError(404, "Çalışan bulunamadı");
  const [type] = await queryRows<{ id: number; birim: "GUN" | "YARIM_GUN" | "SAAT"; bakiyeden_duser: boolean; ozel_nitelikli: boolean }>(
    db,
    sql`SELECT id, birim, bakiyeden_duser, ozel_nitelikli FROM leave_types WHERE id = ${b.leave_type_id} AND aktif`,
  );
  if (!type) throw new HttpError(400, "İzin türü bulunamadı");
  if (type.birim !== b.aralik.kapsam) throw new HttpError(400, `Bu izin türü ${type.birim} kapsamıyla girilir`);

  let aralik: Interval;
  let gun: number;
  const a = b.aralik;
  if (a.kapsam === "GUN") {
    if (a.son_gun < a.ilk_gun) throw new HttpError(400, "Son gün ilk günden önce olamaz");
    if (addDays(a.ilk_gun, MAX_DAYS - 1) < a.son_gun) throw new HttpError(400, `En fazla ${MAX_DAYS} gün`);
    aralik = { baslangic: businessDayWindow(a.ilk_gun, emp.saatDilimi).baslangic, bitis: businessDayWindow(a.son_gun, emp.saatDilimi).bitis };
    gun = [...(await workdayShares(db, emp, a.ilk_gun, a.son_gun)).values()].reduce((s, x) => s + x, 0);
    if (gun === 0 && !type.ozel_nitelikli) throw new HttpError(400, "Seçilen günlerde çalışma beklenmiyor (hafta tatili ya da resmi tatil)");
  } else if (a.kapsam === "YARIM_GUN") {
    const share = (await workdayShares(db, emp, a.tarih, a.tarih)).get(a.tarih) ?? 0;
    if (share < 1) throw new HttpError(400, "Bu gün tam çalışma günü değil");
    const mesai = workHours(emp, a.tarih);
    // Ofisin öğle arası yoksa gün 13:00'te bölünür (aynı uçlu localRange ertesi güne taşar; doğrudan an kullanılır).
    const split = zonedToUtc(a.tarih, HALF_DAY_HOLIDAY_START, emp.saatDilimi);
    const lunch = lunchWindow(emp, a.tarih) ?? { baslangic: split, bitis: split };
    aralik = a.yarim === "SABAH" ? { baslangic: mesai.baslangic, bitis: lunch.bitis } : { baslangic: lunch.baslangic, bitis: mesai.bitis };
    if (aralik.bitis <= aralik.baslangic) throw new HttpError(400, "Mesai saatleri yarım gün izne uygun değil");
    gun = 0.5;
  } else {
    aralik = { baslangic: new Date(a.baslangic), bitis: new Date(a.bitis) };
    if (aralik.bitis <= aralik.baslangic) throw new HttpError(400, "Bitiş başlangıçtan sonra olmalı");
    const tarih = businessDayOf(aralik.baslangic, emp.saatDilimi);
    if (aralik.bitis > businessDayWindow(tarih, emp.saatDilimi).bitis) throw new HttpError(400, "Saatlik izin tek bir iş günü içinde olmalı");
    const mesai = workHours(emp, tarih);
    gun = round1((aralik.bitis.getTime() - aralik.baslangic.getTime()) / (mesai.bitis.getTime() - mesai.baslangic.getTime()));
  }
  const dusulen = type.bakiyeden_duser ? gun : null;
  if (aralik.baslangic < now && !type.ozel_nitelikli && !b.not_metni) {
    throw new HttpError(400, "Başlamış ya da geçmiş tarihli izin için gerekçe yazılmalı");
  }

  const [overlap] = await queryRows<{ id: string }>(
    db,
    sql`SELECT id FROM leave_requests WHERE employee_id = ${employeeId} AND id <> ${b.id} AND durum IN ('BEKLIYOR','ONAYLANDI')
        AND tstzrange(baslangic, bitis) && tstzrange(${aralik.baslangic.toISOString()}, ${aralik.bitis.toISOString()})`,
  );
  if (overlap) throw new HttpError(409, "Bu aralıkla çakışan bir izin talebi var");

  return db.transaction(async (tx) => {
    const res = await tx.execute(sql`
      INSERT INTO leave_requests (id, employee_id, leave_type_id, baslangic, bitis, dusulen_gun, durum, talep_eden, not_metni)
      VALUES (${b.id}, ${employeeId}, ${type.id}, ${aralik.baslangic.toISOString()}, ${aralik.bitis.toISOString()}, ${dusulen},
              'BEKLIYOR', ${employeeId}, ${b.not_metni ?? null})
      ON CONFLICT (id) DO NOTHING`);
    if (!res.rowCount) return false;
    await audit(tx, employeeId, "IZIN_TALEP", `leave_request:${b.id}`, { leave_type_id: type.id, dusulen_gun: dusulen });
    // Rapor onaylanana kadar da izinli sayılır: takvim hemen değişir.
    if (type.ozel_nitelikli) await enqueueRange(tx, employeeId, aralik.baslangic, aralik.bitis);
    return true;
  });
}

/** İzni iptal eder ya da bekleyen talebi geri çeker (yetki: mayCancel). */
export async function cancelLeave(db: Db, u: Actor, id: string, gerekceIn?: string): Promise<void> {
  const now = new Date();
  const m = (await loadMeta(db, [id])).get(id);
  if (!m) throw new HttpError(404, "İzin talebi bulunamadı");
  if (m.durum === "IPTAL" || m.durum === "REDDEDILDI") throw new HttpError(409, "Talep zaten kapanmış");
  if (!(await mayCancel(db, u, m, now))) {
    throw new HttpError(403, m.durum === "ONAYLANDI" && m.baslangic <= now ? "Başlamış izni yalnızca İK iptal edebilir" : "Bu izni iptal etme yetkin yok");
  }
  const gerekce = gerekceIn?.trim() || null;
  const done = await db.transaction(async (tx) => {
    const res = await tx.execute(sql`UPDATE leave_requests SET durum = 'IPTAL' WHERE id = ${m.id} AND durum = ${m.durum} RETURNING id`);
    if (!res.rowCount) return false;
    const gun = Number(m.dusulen_gun ?? 0);
    if (m.durum === "ONAYLANDI" && gun > 0) {
      await tx.execute(sql`
        INSERT INTO leave_balances (employee_id, hareket, gun, leave_request_id, gerekce)
        VALUES (${m.employee_id}, 'DUZELTME', ${gun}, ${m.id}, 'İzin iptali')`);
    }
    await enqueueRange(tx, m.employee_id, m.baslangic, m.bitis);
    await audit(tx, u.employeeId, "IZIN_IPTAL", `leave_request:${m.id}`, { calisan: m.employee_id, onceki_durum: m.durum, gerekce });
    return true;
  });
  if (!done) throw new HttpError(409, "Talep bu sırada değişti; yeniden deneyin");
}

/** Çalışanın kendi talepleri (son 60 gün ve ilerisi), türüyle; ajan penceresi için. */
export async function ownLeaves(db: Db, employeeId: string): Promise<z.infer<typeof LeaveRequestsResponse>["izinler"]> {
  const rows = await queryRows<{
    id: string; crm_personel_id: string; ad_soyad: string | null; baslangic: Date; bitis: Date; tur: string; durum: Durum;
    ozel: boolean; dusulen_gun: string | null; not_metni: string | null; karar_gerekcesi: string | null; talep_zamani: Date;
  }>(
    db,
    sql`SELECT r.id, e.crm_personel_id, e.ad_soyad, r.baslangic, r.bitis, t.ad AS tur, r.durum, t.ozel_nitelikli AS ozel,
               r.dusulen_gun, r.not_metni, r.karar_gerekcesi, r.talep_zamani
        FROM leave_requests r JOIN leave_types t ON t.id = r.leave_type_id JOIN employees e ON e.id = r.employee_id
        WHERE r.employee_id = ${employeeId} AND r.bitis > now() - interval '60 days'
        ORDER BY r.baslangic DESC`,
  );
  const meta = await loadMeta(db, rows.map((r) => r.id));
  const now = new Date();
  const self: Actor = { employeeId, hr: false };
  return Promise.all(
    rows.map(async (r) => ({
      id: r.id,
      calisan: { employee_id: employeeId, crm_personel_id: r.crm_personel_id, ad_soyad: r.ad_soyad },
      baslangic: r.baslangic.toISOString(),
      bitis: r.bitis.toISOString(),
      tur: r.tur,
      durum: r.durum,
      etkin: r.durum === "ONAYLANDI" || (r.durum === "BEKLIYOR" && r.ozel),
      dusulen_gun: r.dusulen_gun === null ? null : Number(r.dusulen_gun),
      not_metni: r.not_metni,
      karar_gerekcesi: r.karar_gerekcesi,
      talep_zamani: r.talep_zamani.toISOString(),
      karar_verebilir: false,
      iptal_edebilir: await mayCancel(db, self, meta.get(r.id)!, now),
    })),
  );
}

/** Bekleyen taleplerin de düşüleceği varsayımıyla kalan yıllık izin bakiyesi. */
export async function balanceAfterPending(db: Db, employeeId: string): Promise<number> {
  const [pending] = await queryRows<{ gun: string | null }>(
    db,
    sql`SELECT sum(dusulen_gun) AS gun FROM leave_requests WHERE employee_id = ${employeeId} AND durum = 'BEKLIYOR'`,
  );
  return round1((await leaveBalance(db, employeeId)).bakiye_gun - Number(pending?.gun ?? 0));
}

const workHours = (emp: EmployeeRow, tarih: string): Interval =>
  localRange(tarih, emp.mesaiBaslangic ?? DEFAULT_WORK_HOURS.baslangic, emp.mesaiBitis ?? DEFAULT_WORK_HOURS.bitis, emp.saatDilimi);

export const leaveRoutes = (db: Db, auth: UserAuthOptions | null): FastifyPluginAsyncZod =>
  async (app) => {
    app.addHook("preHandler", requireUser(db, auth));

    const toItem = async (u: Actor, r: ViewRow, m: Meta | undefined, now: Date) => ({
      id: r.id,
      calisan: { employee_id: r.employee_id, crm_personel_id: r.crm_personel_id, ad_soyad: r.ad_soyad },
      baslangic: r.baslangic.toISOString(),
      bitis: r.bitis.toISOString(),
      tur: r.tur,
      durum: r.durum,
      etkin: r.etkin,
      dusulen_gun: r.dusulen_gun === null ? null : Number(r.dusulen_gun),
      not_metni: r.not_metni,
      karar_gerekcesi: r.karar_gerekcesi,
      talep_zamani: r.talep_zamani?.toISOString() ?? null,
      karar_verebilir: m ? await mayDecide(db, u, m) : false,
      iptal_edebilir: m ? await mayCancel(db, u, m, now) : false,
    });

    const viewerOf = (u: Actor) => ({ employeeId: u.employeeId, ik: u.hr });

    app.get(
      "/leave-types",
      { schema: { tags: ["izin"], summary: "İzin türleri", security, response: { 200: LeaveTypesResponse, ...errors } } },
      async () => ({
        turler: await queryRows<z.infer<typeof LeaveTypesResponse>["turler"][number]>(
          db,
          sql`SELECT id, ad, birim, bakiyeden_duser, ozel_nitelikli FROM leave_types WHERE aktif ORDER BY id`,
        ),
      }),
    );

    app.get(
      "/leave-requests",
      {
        schema: {
          tags: ["izin"],
          summary: "İzin talepleri ya da onay kuyruğu (bekleyen=true)",
          description:
            "Görünürlük: çalışan kendisininkini türüyle; yönetici zinciri türüyle (raporu türsüz); ekip arkadaşı ve ofis müdürü " +
            "yalnızca etkin izni türsüz; İK herkesinkini. Kuyruk: rapor İK'nın, diğerleri hesaplanan onaylayanın.",
          security,
          querystring: LeaveRequestsQuery,
          response: { 200: LeaveRequestsResponse, ...errors },
        },
      },
      async (req) => {
        const user = req.authUser!;
        const u = actorOf(user);
        const now = new Date();
        const bugun = businessDayOf(now, user.saatDilimi);
        const from = req.query.from ?? addDays(bugun, -30);
        const to = req.query.to ?? addDays(bugun, 60);
        const rows = await withViewer(db, viewerOf(u), (v) =>
          queryRows<ViewRow>(
            v,
            req.query.bekleyen
              ? sql`${viewSelect} WHERE v.durum = 'BEKLIYOR' AND v.employee_id <> gtts_izleyen() ORDER BY v.talep_zamani`
              : sql`${viewSelect} WHERE v.baslangic < (${to}::date + 2)::timestamptz AND v.bitis > (${from}::date - 1)::timestamptz
                    ORDER BY v.baslangic DESC`,
          ),
        );
        const meta = await loadMeta(db, rows.map((r) => r.id));
        const kept = req.query.bekleyen ? await filterAsync(rows, async (r) => !!meta.get(r.id) && inQueue(db, u, meta.get(r.id)!)) : rows;
        return { izinler: await Promise.all(kept.map((r) => toItem(u, r, meta.get(r.id), now))) };
      },
    );

    app.post(
      "/leave-requests",
      {
        schema: {
          tags: ["izin"],
          summary: "Kendime izin talebi açar",
          description:
            "Kapsam izin türünün birimiyle aynı olmalı (GUN / YARIM_GUN / SAAT). Bakiyeden düşen gün sayısı hafta tatili ve resmi " +
            "tatiller hariç hesaplanır. Başlamış ya da geçmiş tarihli talepte not (gerekçe) zorunludur (rapor hariç). Aynı kimlikle " +
            "tekrar gönderim çift kayıt açmaz; çakışan bekleyen ya da onaylı izin 409.",
          security,
          body: LeaveRequestCreate,
          response: { 200: LeaveRequestCreated, 201: LeaveRequestCreated, ...errors },
        },
      },
      async (req, reply) => {
        const user = req.authUser!;
        const u = actorOf(user);
        const b = req.body;
        const now = new Date();
        const created = await submitLeave(db, u.employeeId, b);
        const [row] = await withViewer(db, viewerOf(u), (v) => queryRows<ViewRow>(v, sql`${viewSelect} WHERE v.id = ${b.id} AND v.employee_id = gtts_izleyen()`));
        if (!row) throw new HttpError(409, "Bu kimlik başka bir kayıtta kullanılmış");
        const meta = await loadMeta(db, [b.id]);
        const item = await toItem(u, row, meta.get(b.id), now);
        return reply.code(created ? 201 : 200).send({ ...item, bakiye_sonrasi_gun: await balanceAfterPending(db, u.employeeId) });
      },
    );

    app.post(
      "/leave-requests/:id/decision",
      {
        schema: {
          tags: ["izin"],
          summary: "İzin onayı ya da reddi",
          description: "Rapor yalnızca İK tarafından karara bağlanır. Onaylanan iznin düşülen günleri bakiyeden düşer.",
          security,
          params: DecisionParams,
          body: LeaveDecisionRequest,
          response: { 200: DecisionResponse, ...errors },
        },
      },
      async (req) => {
        const user = req.authUser!;
        const u = actorOf(user);
        const m = (await loadMeta(db, [req.params.id])).get(req.params.id);
        if (!m) throw new HttpError(404, "İzin talebi bulunamadı");
        if (m.durum !== "BEKLIYOR") throw new HttpError(409, "Bu talebe zaten karar verilmiş");
        if (!(await mayDecide(db, u, m))) throw new HttpError(403, m.ozel ? "Raporu yalnızca İK onaylar" : "Bu talebe karar verme yetkin yok");

        const durum = req.body.karar === "ONAYLA" ? "ONAYLANDI" : "REDDEDILDI";
        const gerekce = req.body.gerekce?.trim() || null;
        const karar = await db.transaction(async (tx) => {
          const res = await tx.execute(sql`
            UPDATE leave_requests SET durum = ${durum}, onaylayan = ${u.employeeId}, karar_zamani = now(), karar_gerekcesi = ${gerekce}
            WHERE id = ${m.id} AND durum = 'BEKLIYOR' RETURNING karar_zamani`);
          const row = res.rows[0] as { karar_zamani: string } | undefined;
          if (!row) return null;
          const gun = Number(m.dusulen_gun ?? 0);
          if (durum === "ONAYLANDI" && gun > 0) {
            await tx.execute(sql`
              INSERT INTO leave_balances (employee_id, hareket, gun, leave_request_id, gerekce)
              VALUES (${m.employee_id}, 'KULLANIM', ${gun}, ${m.id}, 'İzin')`);
          }
          await enqueueRange(tx, m.employee_id, m.baslangic, m.bitis);
          await audit(tx, u.employeeId, durum === "ONAYLANDI" ? "IZIN_ONAY" : "IZIN_RED", `leave_request:${m.id}`, { calisan: m.employee_id, gerekce });
          return new Date(row.karar_zamani);
        });
        if (!karar) throw new HttpError(409, "Bu talebe zaten karar verilmiş");
        return { id: m.id, durum, onaylayan: u.employeeId, karar_zamani: karar.toISOString() } as const;
      },
    );

    app.post(
      "/leave-requests/:id/cancel",
      {
        schema: {
          tags: ["izin"],
          summary: "İzni iptal eder ya da bekleyen talebi geri çeker",
          description:
            "Onaylı izin başlamadan önce çalışan ya da karar verebilen yönetici, başladıktan sonra yalnızca İK iptal eder. " +
            "Bekleyen talebi çalışan geri çekebilir. Düşülen günler bakiyeye geri eklenir.",
          security,
          params: DecisionParams,
          body: LeaveCancelRequest,
          response: { 204: z.null(), ...errors },
        },
      },
      async (req, reply) => {
        const user = req.authUser!;
        const u = actorOf(user);
        await cancelLeave(db, u, req.params.id, req.body.gerekce);
        return reply.code(204).send(null);
      },
    );

    app.get(
      "/leave-balances/:employee_id",
      {
        schema: {
          tags: ["izin"],
          summary: "İzin bakiyesi ve hareketleri (kendisi ya da İK)",
          security,
          params: LeaveBalanceParams,
          response: { 200: LeaveBalanceResponse, ...errors },
        },
      },
      async (req) => {
        const user = req.authUser!;
        const u = actorOf(user);
        if (req.params.employee_id !== u.employeeId && !isHr(u)) throw new HttpError(403, "Başkasının izin bakiyesini yalnızca İK görür");
        return leaveBalance(db, req.params.employee_id);
      },
    );

    app.post(
      "/leave-balances/:employee_id/adjust",
      {
        schema: {
          tags: ["izin"],
          summary: "İK bakiye düzeltmesi (gerekçeyle)",
          description: "Pozitif gün ekler, negatif düşer. Kendi bakiyesini düzeltemez. Denetim kaydına yazılır.",
          security,
          params: LeaveBalanceParams,
          body: LeaveBalanceAdjust,
          response: { 200: LeaveBalanceResponse, ...errors },
        },
      },
      async (req) => {
        const user = req.authUser!;
        const u = actorOf(user);
        if (!isHr(u)) throw new HttpError(403, "Bakiyeyi yalnızca İK düzeltebilir");
        if (req.params.employee_id === u.employeeId) throw new HttpError(403, "Kendi bakiyeni düzeltemezsin");
        const [e] = await queryRows<{ id: string }>(db, sql`SELECT id FROM employees WHERE id = ${req.params.employee_id}`);
        if (!e) throw new HttpError(404, "Çalışan bulunamadı");
        await db.transaction(async (tx) => {
          await tx.execute(sql`
            INSERT INTO leave_balances (employee_id, hareket, gun, gerekce)
            VALUES (${e.id}, 'DUZELTME', ${req.body.gun}, ${req.body.gerekce})`);
          await audit(tx, u.employeeId, "IZIN_BAKIYE_DUZELTME", `employee:${e.id}`, { gun: req.body.gun, gerekce: req.body.gerekce });
        });
        return leaveBalance(db, e.id);
      },
    );
  };

async function filterAsync<T>(items: readonly T[], pred: (x: T) => Promise<boolean>): Promise<T[]> {
  const keep = await Promise.all(items.map(pred));
  return items.filter((_, i) => keep[i]);
}
