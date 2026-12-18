/**
 * Görev listesi ve proje listesi (CRM). Şartname v2 → Görev ve zaman katmanı; Kim neyi görür, kural 3.
 *
 * Okuma izleyen bağlamında (RLS): görevi atanan, açan, atananın ekip arkadaşları ve yönetici zinciri
 * görür; İK görmez. Yazma uygulama rolüyle, yetki burada denetlenir:
 * - herkes kendine görev açar; başkasına atama ve yeniden atama atananın yönetici zinciriyle (vekalet dahil)
 *   ya da atananın birimini kapsayan GOREV_ATA yetkisiyle sınırlıdır;
 * - görevi atanan, açan, atananın yönetici zinciri ve atananın birimini kapsayan GOREV_ATA yetkisi olan
 *   düzenler ve tamamlar (atayabildiği görevi düzenleyebilir);
 * - çalışanın kendi açıp iptal ettiği görevler (IPTAL, /agent/tasks ve /me/tasks) burada listelenmez ve düzenlenmez;
 * - proje, atanan kişinin bugünkü ekibinin etkin proje listesinden seçilir;
 * - proje listesini ekibin yönetici zinciri (ekip lideri ve üstü) yönetir.
 * Atama denetim kaydına (`GOREV_ATAMA`) yazılır ve atanan kişiye `GOREV` bildirimi gider.
 *
 * Story point (SynergyHub, 0050_is_beyani.sql): kartın puanını atanan kişi belirlemez; görevi düzenleyebilen
 * başka biri belirler. Açık Görev Pazarından gelen kartın puanı ilandan gelir ve kart başkasına atanmaz;
 * teslimi onaylanan kartın puanı değişmez.
 *
 * Sabit ücret (iş başına ücret, 0055_sabit_ucret.sql): yalnızca serbest uzmanın kartına, kartı düzenleyebilen başka
 * biri (Pod Lideri) koyar; Açık Görev kartına konmaz (ücreti ilandaki ödüldür). Kartta onay bekleyen ya da onaylanan
 * beyan varken değişmez. Değişiklik denetim kaydına (`GOREV_SABIT_UCRET`) yazılır, atanana bildirilir. Ücreti yalnızca
 * kartı düzenleyebilenler görür (atanan dahil); ekip arkadaşına null gelir.
 */
import { sql, type SQL } from "drizzle-orm";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import {
  ErrorResponse,
  ProjectCreate,
  ProjectParams,
  ProjectsQuery,
  ProjectsResponse,
  ProjectUpdate,
  Project,
  Task,
  TaskCreate,
  TaskParams,
  TasksQuery,
  TasksResponse,
  TaskUpdate,
  type Preferences,
  type SabitUcret,
} from "@gtts/api";
import { queryRows, rowsOf, withViewer, type Db } from "../db/client.js";
import { requireUser, type AuthUser, type UserAuthOptions } from "../auth/user-token.js";
import { satisaKartBagla, satisKartaUygun } from "./marketing-sales.js";
import { HttpError } from "../http-error.js";
import { audit } from "../audit.js";
import { businessDayOf } from "../compute/tz.js";
import { loadPreferences } from "../preferences.js";
import { managedUnits, subtree } from "../reports/time-by.js";
import { covers, unitOn } from "../auth/permissions.js";
import { linkedProjectOf } from "../task-sync.js";

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
type Writer = Pick<Tx, "execute">;

const errors = { 400: ErrorResponse, 401: ErrorResponse, 403: ErrorResponse, 404: ErrorResponse, 409: ErrorResponse, 503: ErrorResponse };
const security = [{ crmKullanici: [] }];

const ATAMA_YETKISI = "Görevi yalnızca kendine ya da yönettiğin birimlerdeki kişilere atayabilirsin";
const PROJE_EKIPTE_DEGIL = "Proje atanan kişinin ekibinin proje listesinde değil";
const PUAN_ATANANDA_DEGIL = "Kartın story point'ini atanan kişi belirlemez";
const UCRET_ATANANDA_DEGIL = "Kartın sabit ücretini atanan kişi belirlemez";
const UCRET_SERBESTE = "Sabit ücret yalnızca serbest uzmanın kartına konur";
const UCRET_DEVIR = "Sabit ücret yalnızca serbest uzmanın kartına konur; başkasına atamadan önce ücreti kaldır";
const UCRET_KILITLI = "Kartta onay bekleyen ya da onaylanan beyan var: sabit ücret iş başlamadan anlaşılır, artık değişmez";
const UCRET_ACIK_GOREV = "Açık Görev kartının ücreti ilandaki ödüldür; karta sabit ücret konmaz";
/** Pazarlamacı şirket içi işe atanmaz (0056_pazarlama.sql): satışın işini iç ekip yapar. */
const PAZARLAMACIYA_KART = "Pazarlamacıya görev kartı atanmaz";
const ucretMetni = (u: SabitUcret | null, en: boolean) =>
  u ? `${u.tutar.toLocaleString(en ? "en-US" : "tr-TR", { minimumFractionDigits: 0, maximumFractionDigits: 2 })} ${u.para_birimi}` : en ? "none" : "yok";

interface TaskRow {
  id: string;
  baslik: string;
  atanan_id: string;
  atanan_crm: string;
  atanan_ad: string | null;
  olusturan_id: string;
  olusturan_crm: string;
  olusturan_ad: string | null;
  proje_id: string | null;
  proje_ad: string | null;
  crm_musteri_id: string | null;
  is_turu: Task["is_turu"];
  durum: Task["durum"];
  olusturma_zamani: Date;
  tamamlanma_zamani: Date | null;
  story_point: Task["story_point"];
  acik_gorev_id: string | null;
  teslim_onaylandi: boolean;
  duzenlenebilir: boolean;
  sabit_ucret: number | null;
  sabit_ucret_para_birimi: SabitUcret["para_birimi"] | null;
}

/** GOREV_ATA yetkisi atananın o günkü birimini kapsıyor mu (SQL koşulu; `t` görev satırı). */
function assignScope(user: AuthUser, gun: string): SQL {
  const s = user.yetki.yetkiler.get("GOREV_ATA");
  if (!s) return sql`false`;
  if (s.sirket) return sql`true`;
  return sql`EXISTS (SELECT 1 FROM unit_memberships m WHERE m.employee_id = t.atanan_id
      AND m.unit_id = ANY(${sql.param([...s.birimler])}::uuid[])
      AND m.baslangic <= ${gun}::date AND (m.bitis IS NULL OR m.bitis > ${gun}::date))`;
}

/**
 * Görev satırları; düzenleme yetkisi: atanan, açan, atananın yönetici zinciri ya da atananın birimini
 * kapsayan GOREV_ATA yetkisi.
 */
const taskSelect = (user: AuthUser, gun: string, where: SQL) => sql`
  SELECT t.id, t.baslik, t.atanan_id, ea.crm_personel_id AS atanan_crm, ea.ad_soyad AS atanan_ad,
         t.olusturan_id, eo.crm_personel_id AS olusturan_crm, eo.ad_soyad AS olusturan_ad,
         t.proje_id, p.ad AS proje_ad, t.crm_musteri_id, t.is_turu, t.durum, t.olusturma_zamani, t.tamamlanma_zamani,
         t.story_point, b.id AS acik_gorev_id, t.sabit_ucret::float8 AS sabit_ucret, t.sabit_ucret_para_birimi,
         EXISTS (SELECT 1 FROM work_declarations d WHERE d.task_id = t.id AND d.teslim AND d.durum = 'ONAYLANDI') AS teslim_onaylandi,
         (t.atanan_id = ${user.employeeId}::uuid OR t.olusturan_id = ${user.employeeId}::uuid
          OR gtts_yonetir(${user.employeeId}::uuid, t.atanan_id, current_date) OR ${assignScope(user, gun)}) AS duzenlenebilir
  FROM tasks t
  JOIN employees ea ON ea.id = t.atanan_id
  JOIN employees eo ON eo.id = t.olusturan_id
  LEFT JOIN projects p ON p.id = t.proje_id
  LEFT JOIN bounties b ON b.task_id = t.id
  WHERE ${where}`;

function toTask(r: TaskRow): Task {
  return {
    id: r.id,
    baslik: r.baslik,
    atanan: { employee_id: r.atanan_id, crm_personel_id: r.atanan_crm, ad_soyad: r.atanan_ad },
    olusturan: { employee_id: r.olusturan_id, crm_personel_id: r.olusturan_crm, ad_soyad: r.olusturan_ad },
    atandi: r.olusturan_id !== r.atanan_id,
    proje: r.proje_id ? { id: r.proje_id, ad: r.proje_ad ?? "" } : null,
    crm_musteri_id: r.crm_musteri_id,
    is_turu: r.is_turu,
    durum: r.durum,
    olusturma_zamani: r.olusturma_zamani.toISOString(),
    tamamlanma_zamani: r.tamamlanma_zamani?.toISOString() ?? null,
    story_point: r.story_point,
    acik_gorev_id: r.acik_gorev_id,
    teslim_onaylandi: r.teslim_onaylandi,
    sabit_ucret: ucretOf(r),
    duzenlenebilir: r.duzenlenebilir,
  };
}

/** Kartın sabit ücreti; yalnızca kartı düzenleyebilen (atanan dahil) görür. */
function ucretOf(r: TaskRow): SabitUcret | null {
  return r.duzenlenebilir && r.sabit_ucret !== null && r.sabit_ucret_para_birimi ? { tutar: r.sabit_ucret, para_birimi: r.sabit_ucret_para_birimi } : null;
}

const ayniUcret = (a: SabitUcret | null, b: SabitUcret | null) => (a === null ? b === null : b !== null && a.tutar === b.tutar && a.para_birimi === b.para_birimi);

/** Sayfa imleci: sıralama anahtarı (açık mı, açılış anı, kimlik). */
interface Cursor {
  a: 0 | 1;
  t: string;
  i: string;
}
const encodeCursor = (c: Cursor) => Buffer.from(JSON.stringify(c)).toString("base64url");
function decodeCursor(s: string): Cursor {
  try {
    const c = JSON.parse(Buffer.from(s, "base64url").toString()) as Cursor;
    if ((c.a === 0 || c.a === 1) && !Number.isNaN(Date.parse(c.t)) && /^[0-9a-f-]{36}$/i.test(c.i)) return c;
  } catch {
    /* aşağıda */
  }
  throw new HttpError(400, "Geçersiz sayfa imleci");
}

const viewerOf = (u: AuthUser) => ({ employeeId: u.employeeId, ik: u.roller.has("IK") });
const today = (u: AuthUser) => businessDayOf(new Date(), u.saatDilimi);

async function manages(db: Db, me: string, hedef: string, gun: string): Promise<boolean> {
  const [r] = await queryRows<{ ok: boolean }>(db, sql`SELECT gtts_yonetir(${me}::uuid, ${hedef}::uuid, ${gun}::date) AS ok`);
  return r?.ok ?? false;
}

/** Yönetici zinciri (vekalet dahil) ya da kişinin o günkü birimini kapsayan GOREV_ATA yetkisi. */
async function canAssign(db: Db, user: AuthUser, hedef: string, gun: string): Promise<boolean> {
  if (await manages(db, user.employeeId, hedef, gun)) return true;
  const birim = await unitOn(db, hedef, gun);
  return covers(user.yetki, "GOREV_ATA", birim);
}

/** Proje, kişinin o günkü ekiplerinden birinin etkin projesi mi (ya da kişinin görevi olan bir verimx7 projesi). */
async function projectInTeam(db: Db, projeId: string, employeeId: string, gun: string): Promise<boolean> {
  const [p] = await queryRows<{ id: string }>(
    db,
    sql`SELECT p.id FROM projects p
        WHERE p.id = ${projeId} AND p.aktif AND (${linkedProjectOf(employeeId)} OR EXISTS (
          SELECT 1 FROM unit_memberships m WHERE m.unit_id = p.unit_id AND m.employee_id = ${employeeId}
            AND m.baslangic <= ${gun}::date AND (m.bitis IS NULL OR m.bitis > ${gun}::date)))`,
  );
  return Boolean(p);
}

async function unitByCrmId(db: Db, crmBirimId: string): Promise<{ id: string; ad: string } | undefined> {
  const [u] = await queryRows<{ id: string; ad: string }>(db, sql`SELECT id, ad FROM org_units WHERE crm_birim_id = ${crmBirimId}`);
  return u;
}

/** Görev ataması bildirimi, atananın dilinde. */
export async function notifyAssigned(w: Writer, task: { id: string; baslik: string }, atanan: string, atayan: string, now: Date) {
  const [kim] = await rowsOf<{ ad: string }>(w, sql`SELECT coalesce(ad_soyad, crm_personel_id) AS ad FROM employees WHERE id = ${atayan}`);
  const dil: Preferences["dil"] = (await loadPreferences(w, [atanan])).get(atanan)?.dil ?? "tr";
  const ad = kim?.ad ?? "";
  const baslik = dil === "en" ? `New task: ${task.baslik}` : `Yeni görev: ${task.baslik}`;
  const govde = dil === "en" ? `${ad} assigned you a task` : `${ad} sana bir görev atadı`;
  await w.execute(sql`
    INSERT INTO notifications (alici_id, tur, anahtar, baslik, govde, baglanti)
    VALUES (${atanan}, 'GOREV', ${`gorev:${task.id}:${atanan}:${now.toISOString()}`}, ${baslik.slice(0, 200)}, ${govde.slice(0, 1000)},
            ${JSON.stringify({ ekran: "gorevler", gorev_id: task.id })}::jsonb)
    ON CONFLICT (alici_id, anahtar) DO NOTHING`);
}

/** Kartın sabit ücreti değişti: atanana bildirilir. */
async function notifyPrice(w: Writer, task: { id: string; baslik: string }, atanan: string, yapan: string, ucret: SabitUcret | null, now: Date) {
  const [kim] = await rowsOf<{ ad: string }>(w, sql`SELECT coalesce(ad_soyad, crm_personel_id) AS ad FROM employees WHERE id = ${yapan}`);
  const en = ((await loadPreferences(w, [atanan])).get(atanan)?.dil ?? "tr") === "en";
  const baslik = en ? `Fixed price: ${task.baslik}` : `Sabit ücret: ${task.baslik}`;
  const govde = ucret
    ? en
      ? `${kim?.ad ?? ""} set the card's fixed price to ${ucretMetni(ucret, true)}; it is paid when the delivery is approved`
      : `${kim?.ad ?? ""} kartın sabit ücretini ${ucretMetni(ucret, false)} olarak belirledi; teslim onaylanınca hakedişine girer`
    : en
      ? `${kim?.ad ?? ""} removed the card's fixed price; your approved hours are paid at your hourly rate`
      : `${kim?.ad ?? ""} kartın sabit ücretini kaldırdı; onaylanan saatlerin saatlik ücretinle ödenir`;
  await w.execute(sql`
    INSERT INTO notifications (alici_id, tur, anahtar, baslik, govde, baglanti)
    VALUES (${atanan}, 'GOREV', ${`gorev-ucret:${task.id}:${now.toISOString()}`}, ${baslik.slice(0, 200)}, ${govde.slice(0, 1000)},
            ${JSON.stringify({ ekran: "beyan" })}::jsonb)
    ON CONFLICT (alici_id, anahtar) DO NOTHING`);
}

async function isSerbest(w: Writer, id: string): Promise<boolean> {
  const [k] = await rowsOf<{ serbest: boolean }>(w, sql`SELECT calisma_turu = 'SERBEST' AS serbest FROM employees WHERE id = ${id}`);
  return k?.serbest ?? false;
}

const TESLIMLE_TAMAMLANIR = "Serbest uzmanın ve Açık Görevin kartı, teslimi onaylanınca tamamlanır";

const isUniqueViolation = (e: unknown) => (e as { code?: string; cause?: { code?: string } }).code === "23505" || (e as { cause?: { code?: string } }).cause?.code === "23505";

export const taskRoutes = (db: Db, auth: UserAuthOptions | null): FastifyPluginAsyncZod =>
  async (app) => {
    app.addHook("preHandler", requireUser(db, auth));

    /** İptal edilmiş görev yok sayılır. */
    async function loadTask(user: AuthUser, id: string): Promise<TaskRow | undefined> {
      const [row] = await queryRows<TaskRow>(db, taskSelect(user, today(user), sql`t.id = ${id} AND t.durum <> 'IPTAL'`));
      return row;
    }

    // ───────────── Görevler ─────────────
    app.get(
      "/tasks",
      {
        schema: {
          tags: ["gorevler"],
          summary: "Görev listesi: görebildiği görevler (açıklar önce, yeniden eskiye)",
          description:
            "Görevi atanan, açan, atananın ekip arkadaşları ve yönetici zinciri (vekalet dahil) görür; İK görmez. " +
            "`birim` verilirse o birimde ya da alt birimlerinde bugün üye olanlara atananlar gelir.",
          security,
          querystring: TasksQuery,
          response: { 200: TasksResponse, ...errors },
        },
      },
      async (req) => {
        const user = req.authUser!;
        const q = req.query;
        const filters: SQL[] = [];
        filters.push(q.durum === "HEPSI" ? sql`t.durum <> 'IPTAL'` : sql`t.durum = ${q.durum}`);
        if (q.atanan_id) filters.push(sql`t.atanan_id = ${q.atanan_id}`);
        if (q.proje_id) filters.push(sql`t.proje_id = ${q.proje_id}`);
        if (q.crm_musteri_id) filters.push(sql`t.crm_musteri_id = ${q.crm_musteri_id}`);
        if (q.ara) filters.push(sql`t.baslik ILIKE ${"%" + q.ara.replace(/[\\%_]/g, (c) => "\\" + c) + "%"}`);
        if (q.birim) {
          const unit = await unitByCrmId(db, q.birim);
          if (!unit) throw new HttpError(404, "Ekip bulunamadı");
          const units = await subtree(db, unit.id);
          const gun = today(user);
          filters.push(sql`t.atanan_id IN (
            SELECT employee_id FROM unit_memberships WHERE unit_id = ANY(${sql.param(units)}::uuid[])
              AND baslangic <= ${gun}::date AND (bitis IS NULL OR bitis > ${gun}::date))`);
        }
        if (q.sonraki) {
          const c = decodeCursor(q.sonraki);
          filters.push(sql`((t.durum = 'ACIK')::int, t.olusturma_zamani, t.id) < (${c.a}, ${c.t}::timestamptz, ${c.i}::uuid)`);
        }
        const where = filters.length ? sql.join(filters, sql` AND `) : sql`true`;
        const rows = await withViewer(db, viewerOf(user), (v) =>
          queryRows<TaskRow>(
            v,
            sql`${taskSelect(user, today(user), where)}
                ORDER BY (t.durum = 'ACIK') DESC, t.olusturma_zamani DESC, t.id DESC
                LIMIT ${q.limit + 1}`,
          ),
        );
        const page = rows.slice(0, q.limit);
        const last = page.at(-1);
        return {
          gorevler: page.map(toTask),
          sonraki:
            rows.length > q.limit && last
              ? encodeCursor({ a: last.durum === "ACIK" ? 1 : 0, t: last.olusturma_zamani.toISOString(), i: last.id })
              : null,
        };
      },
    );

    app.post(
      "/tasks",
      {
        schema: {
          tags: ["gorevler"],
          summary: "Görev açar: kendine ya da yönettiği birimlerdeki birine",
          description:
            "Yalnızca başlık yeterlidir; atanan verilmezse isteyen. Ekip arkadaşına ve başka departmandan birine atanamaz. " +
            "Aynı kimlikle tekrar gönderim yeni görev açmaz (200).",
          security,
          body: TaskCreate,
          response: { 200: Task, 201: Task, ...errors },
        },
      },
      async (req, reply) => {
        const user = req.authUser!;
        const me = user.employeeId;
        const b = req.body;
        const atanan = b.atanan_id ?? me;
        const gun = today(user);

        const existing = await loadTask(user, b.id);
        if (existing) {
          if (existing.olusturan_id !== me) throw new HttpError(409, "Bu görev kimliği başka bir kayıtta kullanılmış");
          return reply.code(200).send(toTask(existing));
        }
        const [emp] = await queryRows<{ id: string; pazarlamaci: boolean }>(
          db,
          sql`SELECT id, calisma_turu = 'PAZARLAMACI' AS pazarlamaci FROM employees WHERE id = ${atanan} AND aktif`,
        );
        if (!emp) throw new HttpError(404, "Çalışan bulunamadı");
        if (emp.pazarlamaci) throw new HttpError(409, PAZARLAMACIYA_KART);
        if (atanan !== me && !(await canAssign(db, user, atanan, gun))) throw new HttpError(403, ATAMA_YETKISI);
        if (b.story_point !== undefined && atanan === me) throw new HttpError(403, PUAN_ATANANDA_DEGIL);
        if (b.sabit_ucret !== undefined) {
          if (atanan === me) throw new HttpError(403, UCRET_ATANANDA_DEGIL);
          if (!(await isSerbest(db, atanan))) throw new HttpError(409, UCRET_SERBESTE);
        }
        if (b.proje_id && !(await projectInTeam(db, b.proje_id, atanan, gun))) throw new HttpError(400, PROJE_EKIPTE_DEGIL);
        if (b.satis_id) await satisKartaUygun(db, user, b.satis_id);

        const now = new Date();
        const created = await db.transaction(async (tx) => {
          const r = await tx.execute(sql`
            INSERT INTO tasks (id, atanan_id, olusturan_id, baslik, proje_id, crm_musteri_id, is_turu, story_point, olusturma_zamani,
                               sabit_ucret, sabit_ucret_para_birimi)
            VALUES (${b.id}, ${atanan}, ${me}, ${b.baslik}, ${b.proje_id ?? null}, ${b.crm_musteri_id ?? null}, ${b.is_turu ?? null},
                    ${b.story_point ?? null}, ${now.toISOString()}, ${b.sabit_ucret?.tutar ?? null}, ${b.sabit_ucret?.para_birimi ?? null})
            ON CONFLICT (id) DO NOTHING`);
          if (!r.rowCount) return false;
          if (b.satis_id) await satisaKartBagla(tx, b.satis_id, b.id);
          if (atanan !== me) {
            await audit(tx, me, "GOREV_ATAMA", b.id, { atanan, onceki: null, baslik: b.baslik });
            await notifyAssigned(tx, { id: b.id, baslik: b.baslik }, atanan, me, now);
          }
          if (b.sabit_ucret) {
            await audit(tx, me, "GOREV_SABIT_UCRET", b.id, { atanan, eski: null, yeni: b.sabit_ucret });
            await notifyPrice(tx, { id: b.id, baslik: b.baslik }, atanan, me, b.sabit_ucret, now);
          }
          return true;
        });
        const task = await loadTask(user, b.id);
        if (!task || (!created && task.olusturan_id !== me)) throw new HttpError(409, "Bu görev kimliği başka bir kayıtta kullanılmış");
        return reply.code(created ? 201 : 200).send(toTask(task));
      },
    );

    app.patch(
      "/tasks/:id",
      {
        schema: {
          tags: ["gorevler"],
          summary: "Görevi düzenler, yeniden atar ya da tamamlar",
          description:
            "Görevi atanan, açan, atananın yönetici zinciri ve atananın birimini kapsayan GOREV_ATA yetkisi olan düzenler ve " +
            "tamamlar; yeniden atama yeni atanana atama yetkisi ister. " +
            "Ekip değişen atamada proje yeni ekibin listesinde değilse `proje_id` de verilmelidir (null kaldırır). " +
            "Story point'i atanan kişi değiştiremez; Açık Görev kartının puanı ve ataması değişmez, teslimi onaylanan kartın puanı kilitlidir. " +
            "Sabit ücreti atanan kişi değiştiremez; yalnızca serbest uzmanın kartına konur, kartta onay bekleyen ya da onaylanan beyan varken değişmez.",
          security,
          params: TaskParams,
          body: TaskUpdate,
          response: { 200: Task, ...errors },
        },
      },
      async (req) => {
        const user = req.authUser!;
        const me = user.employeeId;
        const b = req.body;
        const gun = today(user);

        const task = await loadTask(user, req.params.id);
        if (!task) throw new HttpError(404, "Görev bulunamadı");
        if (!task.duzenlenebilir) {
          const visible = await withViewer(db, viewerOf(user), (v) => queryRows(v, sql`SELECT 1 FROM tasks WHERE id = ${task.id}`));
          throw visible.length ? new HttpError(403, "Bu görevi düzenleme yetkin yok") : new HttpError(404, "Görev bulunamadı");
        }

        const atanan = b.atanan_id ?? task.atanan_id;
        const reassigned = atanan !== task.atanan_id;
        if (reassigned) {
          const [synced] = await queryRows<{ id: string }>(db, sql`SELECT id FROM tasks WHERE id = ${task.id} AND harici_id IS NOT NULL`);
          if (synced) throw new HttpError(409, "verimx7'den gelen görevin kime atandığı verimx7'de değiştirilir");
        }
        if (reassigned && task.acik_gorev_id) {
          throw new HttpError(409, "Açık Görev kartı başkasına atanmaz; üstlenen vazgeçince ilan yeniden açılır");
        }
        if (reassigned) {
          const [k] = await queryRows<{ p: boolean }>(db, sql`SELECT calisma_turu = 'PAZARLAMACI' AS p FROM employees WHERE id = ${atanan}`);
          if (k?.p) throw new HttpError(409, PAZARLAMACIYA_KART);
        }
        const puanDegisir = b.story_point !== undefined && b.story_point !== task.story_point;
        if (puanDegisir) {
          if (task.atanan_id === me || atanan === me) throw new HttpError(403, PUAN_ATANANDA_DEGIL);
          if (task.acik_gorev_id) throw new HttpError(409, "Açık Görev kartının story point'i ilandan gelir; değişmez");
          if (task.teslim_onaylandi) throw new HttpError(409, "Teslimi onaylanan kartın story point'i değişmez");
        }
        const eskiUcret: SabitUcret | null =
          task.sabit_ucret !== null && task.sabit_ucret_para_birimi ? { tutar: task.sabit_ucret, para_birimi: task.sabit_ucret_para_birimi } : null;
        const yeniUcret = b.sabit_ucret !== undefined ? b.sabit_ucret : eskiUcret;
        const ucretDegisir = !ayniUcret(eskiUcret, yeniUcret);
        if (ucretDegisir) {
          if (task.atanan_id === me || atanan === me) throw new HttpError(403, UCRET_ATANANDA_DEGIL);
          if (task.acik_gorev_id) throw new HttpError(409, UCRET_ACIK_GOREV);
        }
        if (yeniUcret && (ucretDegisir || reassigned) && !(await isSerbest(db, atanan))) {
          throw new HttpError(409, reassigned && !ucretDegisir ? UCRET_DEVIR : UCRET_SERBESTE);
        }
        if (reassigned) {
          const [emp] = await queryRows<{ id: string }>(db, sql`SELECT id FROM employees WHERE id = ${atanan} AND aktif`);
          if (!emp) throw new HttpError(404, "Çalışan bulunamadı");
          if (atanan !== me && !(await canAssign(db, user, atanan, gun))) throw new HttpError(403, ATAMA_YETKISI);
        }
        const proje = b.proje_id !== undefined ? b.proje_id : task.proje_id;
        if (proje && (b.proje_id !== undefined || reassigned) && !(await projectInTeam(db, proje, atanan, gun))) {
          throw new HttpError(400, PROJE_EKIPTE_DEGIL);
        }

        const sets: SQL[] = [];
        if (b.baslik !== undefined) sets.push(sql`baslik = ${b.baslik}`);
        if (reassigned) sets.push(sql`atanan_id = ${atanan}`);
        if (b.proje_id !== undefined) sets.push(sql`proje_id = ${b.proje_id}`);
        if (b.crm_musteri_id !== undefined) sets.push(sql`crm_musteri_id = ${b.crm_musteri_id}`);
        if (b.is_turu !== undefined) sets.push(sql`is_turu = ${b.is_turu}`);
        if (puanDegisir) sets.push(sql`story_point = ${b.story_point ?? null}`);
        if (ucretDegisir) sets.push(sql`sabit_ucret = ${yeniUcret?.tutar ?? null}, sabit_ucret_para_birimi = ${yeniUcret?.para_birimi ?? null}`);
        if (b.durum !== undefined && b.durum !== task.durum) {
          // Serbest uzmanın ve Açık Görevin kartı teslimin onaylanmasıyla (iş beyanı) tamamlanır: elle tamamlanan kart
          // story point primi ve Başarı Puanı getirmesin.
          if (b.durum === "TAMAMLANDI") {
            const [k] = await queryRows<{ serbest: boolean }>(db, sql`SELECT calisma_turu = 'SERBEST' AS serbest FROM employees WHERE id = ${atanan}`);
            if (task.acik_gorev_id || k?.serbest) throw new HttpError(409, TESLIMLE_TAMAMLANIR);
          }
          sets.push(sql`durum = ${b.durum}`); // tamamlanma_zamani tetikleyiciyle (0027)
        }
        if (sets.length) {
          const now = new Date();
          await db.transaction(async (tx) => {
            if (puanDegisir || ucretDegisir) {
              // Teslim kararı ve beyan gönderimi kartı kilitler (story point ve ücret beyana yazılır): kilit alındıktan
              // sonra yeniden bakılır.
              await tx.execute(sql`SELECT 1 FROM tasks WHERE id = ${task.id} FOR UPDATE`);
              const [k] = await rowsOf<{ teslimli: boolean; beyanli: boolean }>(tx, sql`
                SELECT EXISTS (SELECT 1 FROM work_declarations x WHERE x.task_id = ${task.id} AND x.teslim AND x.durum = 'ONAYLANDI') AS teslimli,
                       EXISTS (SELECT 1 FROM work_declarations x WHERE x.task_id = ${task.id} AND x.durum IN ('BEKLIYOR', 'ONAYLANDI')) AS beyanli`);
              if (puanDegisir && k?.teslimli) throw new HttpError(409, "Teslimi onaylanan kartın story point'i değişmez");
              if (ucretDegisir && k?.beyanli) throw new HttpError(409, UCRET_KILITLI);
            }
            await tx.execute(sql`UPDATE tasks SET ${sql.join(sets, sql`, `)} WHERE id = ${task.id}`);
            if (ucretDegisir) {
              await audit(tx, me, "GOREV_SABIT_UCRET", task.id, { atanan, eski: eskiUcret, yeni: yeniUcret });
              await notifyPrice(tx, { id: task.id, baslik: b.baslik ?? task.baslik }, atanan, me, yeniUcret, now);
            }
            if (reassigned) {
              await audit(tx, me, "GOREV_ATAMA", task.id, { atanan, onceki: task.atanan_id, baslik: b.baslik ?? task.baslik });
              if (atanan !== me) await notifyAssigned(tx, { id: task.id, baslik: b.baslik ?? task.baslik }, atanan, me, now);
            }
          });
        }
        return toTask((await loadTask(user, task.id))!);
      },
    );

    // ───────────── Proje listesi ─────────────
    interface ProjectRow {
      id: string;
      ad: string;
      aktif: boolean;
      unit_id: string;
      crm_birim_id: string | null;
      birim_ad: string;
    }
    const toProject = (r: ProjectRow, yonetilen: Set<string>): Project => ({
      id: r.id,
      ad: r.ad,
      aktif: r.aktif,
      birim: { crm_birim_id: r.crm_birim_id, ad: r.birim_ad },
      yonetebilir: yonetilen.has(r.unit_id),
    });
    const projectSelect = (where: SQL) => sql`
      SELECT p.id, p.ad, p.aktif, p.unit_id, u.crm_birim_id, u.ad AS birim_ad
      FROM projects p JOIN org_units u ON u.id = p.unit_id WHERE ${where}`;
    const YONETIM_YETKISI = "Proje listesini yalnızca ekibin yönetici zinciri yönetir";

    app.get(
      "/projects",
      {
        schema: {
          tags: ["gorevler"],
          summary: "Ekibin proje listesi",
          description: "Ekibin üyeleri ve yönetici zinciri görür. `birim` verilmezse isteyenin bugünkü ekip(ler)i.",
          security,
          querystring: ProjectsQuery,
          response: { 200: ProjectsResponse, ...errors },
        },
      },
      async (req) => {
        const user = req.authUser!;
        const gun = today(user);
        const yonetilen = new Set(await managedUnits(db, user.employeeId));
        const memberOf = (
          await queryRows<{ unit_id: string }>(
            db,
            sql`SELECT unit_id FROM unit_memberships WHERE employee_id = ${user.employeeId}
                  AND baslangic <= ${gun}::date AND (bitis IS NULL OR bitis > ${gun}::date)`,
          )
        ).map((r) => r.unit_id);
        let units: string[];
        if (req.query.birim) {
          const unit = await unitByCrmId(db, req.query.birim);
          if (!unit) throw new HttpError(404, "Ekip bulunamadı");
          if (!memberOf.includes(unit.id) && !yonetilen.has(unit.id)) throw new HttpError(403, "Bu ekibin proje listesini görme yetkin yok");
          units = [unit.id];
        } else {
          units = memberOf;
        }
        // Without a team asked for, the verimx7 projects the person has tasks in are listed too.
        const linked = req.query.birim ? sql`` : sql`OR ${linkedProjectOf(user.employeeId)}`;
        const rows = await queryRows<ProjectRow>(
          db,
          sql`${projectSelect(sql`(p.unit_id = ANY(${sql.param(units)}::uuid[]) ${linked}) ${req.query.pasifler ? sql`` : sql`AND p.aktif`}`)}
              ORDER BY u.ad, p.aktif DESC, lower(p.ad)`,
        );
        return { projeler: rows.map((r) => toProject(r, yonetilen)) };
      },
    );

    app.post(
      "/projects",
      {
        schema: {
          tags: ["gorevler"],
          summary: "Ekibin proje listesine proje ekler (ekibin yönetici zinciri)",
          security,
          body: ProjectCreate,
          response: { 200: Project, 201: Project, ...errors },
        },
      },
      async (req, reply) => {
        const user = req.authUser!;
        const b = req.body;
        const unit = await unitByCrmId(db, b.birim);
        if (!unit) throw new HttpError(404, "Ekip bulunamadı");
        const yonetilen = new Set(await managedUnits(db, user.employeeId));
        if (!yonetilen.has(unit.id)) throw new HttpError(403, YONETIM_YETKISI);
        const [same] = await queryRows<ProjectRow>(db, projectSelect(sql`p.id = ${b.id}`));
        if (same) {
          if (same.unit_id !== unit.id || same.ad !== b.ad) throw new HttpError(409, "Bu proje kimliği başka bir kayıtta kullanılmış");
          return reply.code(200).send(toProject(same, yonetilen));
        }
        try {
          await db.transaction(async (tx) => {
            await tx.execute(sql`INSERT INTO projects (id, ad, unit_id) VALUES (${b.id}, ${b.ad}, ${unit.id})`);
            await audit(tx, user.employeeId, "PROJE_TANIMI", b.id, { birim: unit.id, ad: b.ad });
          });
        } catch (e) {
          if (isUniqueViolation(e)) throw new HttpError(409, "Bu ekipte aynı adla bir proje var");
          throw e;
        }
        const [row] = await queryRows<ProjectRow>(db, projectSelect(sql`p.id = ${b.id}`));
        return reply.code(201).send(toProject(row!, yonetilen));
      },
    );

    app.patch(
      "/projects/:id",
      {
        schema: {
          tags: ["gorevler"],
          summary: "Projenin adını değiştirir ya da pasifleştirir (ekibin yönetici zinciri)",
          description: "Pasif proje yeni görevlerde seçilemez; onunla etiketli görevler ve raporlar değişmez.",
          security,
          params: ProjectParams,
          body: ProjectUpdate,
          response: { 200: Project, ...errors },
        },
      },
      async (req) => {
        const user = req.authUser!;
        const b = req.body;
        const [p] = await queryRows<ProjectRow>(db, projectSelect(sql`p.id = ${req.params.id}`));
        if (!p) throw new HttpError(404, "Proje bulunamadı");
        const yonetilen = new Set(await managedUnits(db, user.employeeId));
        if (!yonetilen.has(p.unit_id)) throw new HttpError(403, YONETIM_YETKISI);
        const sets: SQL[] = [];
        if (b.ad !== undefined && b.ad !== p.ad) sets.push(sql`ad = ${b.ad}`);
        if (b.aktif !== undefined && b.aktif !== p.aktif) sets.push(sql`aktif = ${b.aktif}`);
        if (sets.length) {
          try {
            await db.transaction(async (tx) => {
              await tx.execute(sql`UPDATE projects SET ${sql.join(sets, sql`, `)} WHERE id = ${p.id}`);
              await audit(tx, user.employeeId, "PROJE_DEGISIKLIGI", p.id, { onceki: { ad: p.ad, aktif: p.aktif }, yeni: b });
            });
          } catch (e) {
            if (isUniqueViolation(e)) throw new HttpError(409, "Bu ekipte aynı adla bir proje var");
            throw e;
          }
        }
        const [row] = await queryRows<ProjectRow>(db, projectSelect(sql`p.id = ${p.id}`));
        return toProject(row!, yonetilen);
      },
    );
  };
