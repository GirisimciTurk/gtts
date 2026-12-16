/**
 * Yönetim ekranları (/manage/...) · 2026-12-04 kararı: personel, mesai, mola kuralları, birimler ve
 * yetkiler SyncHUB'da yönetilir. Yetki modeli ve kaynakları: src/auth/permissions.ts.
 *
 * Kurallar:
 * - Her işlem, hedef kişinin şu anki birimini (birim değişikliğinde yeni birimi de) kapsayan yetkiyle yapılır;
 *   birimi olmayan kişi için şirket geneli yetki gerekir.
 * - Kimse kendi kaydını, yetkisini değiştiremez ve kendini işten çıkaramaz (genel müdür kendi kartını düzenleyebilir).
 * - Genel müdürün kaydına yalnızca kendisi dokunur; şirket yöneticisininkine genel müdür ve diğer yöneticiler.
 * - Yetki veren yalnızca sahip olduğu yetkiyi, kendi kapsamı içinde verir ya da geri alır.
 * - Bir birimin yöneticisini, o birimin üst birimini kapsayan BIRIM_YONET değiştirir (şirket biriminin
 *   yöneticisini yalnızca genel müdür).
 * Her değişiklik denetim kaydına (audit_log) yazılır.
 */
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import {
  COMPANY_ONLY_PERMISSIONS,
  EmployeeAdminSet,
  EmployeeCreate,
  AuditQuery,
  AuditResponse,
  EmployeeImport,
  EmployeeImportResponse,
  EmployeePermissionsResponse,
  EmployeeTerminate,
  EmployeeUpdate,
  ErrorResponse,
  ManagedEmployee,
  ManagedEmployeeParams,
  ManagedEmployeesQuery,
  ManagedEmployeesResponse,
  ManagedOfficeParams,
  ManagedOfficesResponse,
  ManagedUnit,
  ManagedUnitParams,
  ManagedUnitsResponse,
  ManageMeResponse,
  OfficeLunchUpdate,
  PermissionAssignmentCreate,
  PermissionAssignmentParams,
  PermissionRevokeSet,
  PermissionsResponse,
  PermissionTemplate,
  PermissionTemplateCreate,
  PermissionTemplateParams,
  PermissionTemplateUpdate,
  UnitCreate,
  UnitUpdate,
  type CalismaTuru,
  type CompanyKind,
  type Permission,
} from "@gtts/api";
import { z } from "zod";
import { queryRows, rowsOf, type Db } from "../db/client.js";
import { requireUser, type AuthUser, type UserAuthOptions } from "../auth/user-token.js";
import { covers, hasAny, isCompanyHead, loadPermissions, toScopes, type Permissions } from "../auth/permissions.js";
import { HttpError } from "../http-error.js";
import { audit, PLATFORM_ACTOR, PLATFORM_ACTOR_NAME } from "../audit.js";
import { setCompanyAdmin } from "../teams.js";
import { nextNumber } from "../numbers.js";
import { HOME_COMPANY, currentCompany } from "../db/company.js";
import { addDays, businessDayOf } from "../compute/tz.js";

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

const errors = { 400: ErrorResponse, 401: ErrorResponse, 403: ErrorResponse, 404: ErrorResponse, 409: ErrorResponse, 503: ErrorResponse };
const security = [{ crmKullanici: [] }];
const tags = ["yönetim"];
const Ok = z.object({ tamam: z.literal(true) });

const KAPSAM_DISI = "Bu kişi yetkinin kapsamında değil";
const EPOSTA_KAYITLI = "Bu e-posta adresiyle kayıtlı bir personel var";

/**
 * Eşzamanlı iki istekte aynı e-posta ön denetimi geçebilir; tekil indeks (employees_eposta) ihlali
 * 500 yerine verilen iletiyle 409 olarak döner. Öbür hatalar olduğu gibi fırlatılır.
 */
const epostaCakismasi =
  (mesaj: string) =>
  (err: unknown): never => {
    const kok = (err instanceof Error && err.cause ? err.cause : err) as { code?: string; constraint?: string } | null;
    if (kok?.code === "23505" && kok.constraint === "employees_eposta") throw new HttpError(409, mesaj);
    throw err;
  };

function validTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

async function one<T>(db: Pick<Db, "execute">, q: ReturnType<typeof sql>): Promise<T | undefined> {
  return (await db.execute(q)).rows[0] as T | undefined;
}

interface EmpRow {
  id: string;
  crm_personel_id: string;
  ad_soyad: string | null;
  eposta: string | null;
  birim_id: string | null;
  birim_ad: string | null;
  ofis_kodu: string | null;
  calisma_turu: CalismaTuru;
  sehir: string | null;
  ulke: string;
  saat_dilimi: string;
  mesai_baslangic: string | null;
  mesai_bitis: string | null;
  calisma_gunleri: number[];
  esnek_mesai: boolean;
  gunluk_mola_dk: number | null;
  etkin_mola_dk: number | null;
  ise_giris: string | null;
  ayrilis: string | null;
  aktif: boolean;
  yonettigi: { id: string; ad: string }[];
  genel_mudur: boolean;
  sirket_yoneticisi: boolean;
}

/** Personel satırları; birim açık ekip üyeliğinden, mola hakkı kişi ya da birim zincirinden. */
function employeeQuery(where: ReturnType<typeof sql>) {
  return sql`
    SELECT e.id, e.crm_personel_id, e.ad_soyad, e.eposta, m.unit_id AS birim_id, u.ad AS birim_ad, o.kod AS ofis_kodu,
           e.calisma_turu, e.sehir, e.ulke, e.saat_dilimi, to_char(e.mesai_baslangic, 'HH24:MI') AS mesai_baslangic,
           to_char(e.mesai_bitis, 'HH24:MI') AS mesai_bitis, e.calisma_gunleri::int[] AS calisma_gunleri,
           e.esnek_mesai, e.gunluk_mola_dk::int AS gunluk_mola_dk,
           coalesce(e.gunluk_mola_dk, (
             WITH RECURSIVE z AS (
               SELECT id, ust_birim_id, gunluk_mola_dk, 0 AS d FROM org_units WHERE id = m.unit_id
               UNION ALL SELECT p.id, p.ust_birim_id, p.gunluk_mola_dk, z.d + 1 FROM org_units p JOIN z ON p.id = z.ust_birim_id WHERE z.d < 20
             ) SELECT gunluk_mola_dk FROM z WHERE gunluk_mola_dk IS NOT NULL ORDER BY d LIMIT 1))::int AS etkin_mola_dk,
           e.ise_giris::text, e.ayrilis::text, e.aktif,
           coalesce((SELECT json_agg(json_build_object('id', y.id, 'ad', y.ad) ORDER BY y.ad) FROM org_units y WHERE y.yonetici_id = e.id), '[]') AS yonettigi,
           EXISTS (SELECT 1 FROM org_units g WHERE g.ust_birim_id IS NULL AND g.tur = 'SIRKET' AND g.yonetici_id = e.id) AS genel_mudur, e.sirket_yoneticisi
    FROM employees e
    LEFT JOIN LATERAL (SELECT unit_id FROM unit_memberships WHERE employee_id = e.id AND bitis IS NULL ORDER BY baslangic DESC LIMIT 1) m ON true
    LEFT JOIN org_units u ON u.id = m.unit_id
    LEFT JOIN offices o ON o.id = e.office_id
    WHERE e.imha_zamani IS NULL AND ${where}
    ORDER BY e.aktif DESC, lower(coalesce(e.ad_soyad, e.crm_personel_id))`;
}

const toEmployee = (r: EmpRow): ManagedEmployee => ({
  id: r.id,
  crm_personel_id: r.crm_personel_id,
  ad_soyad: r.ad_soyad,
  eposta: r.eposta,
  birim: r.birim_id ? { id: r.birim_id, ad: r.birim_ad } : null,
  ofis_kodu: r.ofis_kodu,
  calisma_turu: r.calisma_turu,
  sehir: r.sehir,
  ulke: r.ulke,
  saat_dilimi: r.saat_dilimi,
  mesai_baslangic: r.mesai_baslangic,
  mesai_bitis: r.mesai_bitis,
  calisma_gunleri: r.calisma_gunleri,
  esnek_mesai: r.esnek_mesai,
  gunluk_mola_dk: r.gunluk_mola_dk,
  etkin_mola_dk: r.etkin_mola_dk,
  ise_giris: r.ise_giris,
  ayrilis: r.ayrilis,
  aktif: r.aktif,
  yonettigi: r.yonettigi,
  genel_mudur: r.genel_mudur,
  sirket_yoneticisi: r.sirket_yoneticisi,
});

async function loadEmployee(db: Pick<Db, "execute">, id: string): Promise<EmpRow | undefined> {
  return one<EmpRow>(db, employeeQuery(sql`e.id = ${id}::uuid`));
}

const ADMIN_PROTECTED = "Yöneticinin kaydını yalnızca ekibin sahibi ve diğer yöneticiler değiştirir";

/** Kişiye bir işlem için dokunulabilir mi: kendisi değil, genel müdür değil (genel müdür hariç), birimi kapsamda. */
function requireTarget(user: AuthUser, target: EmpRow, yetki: Permission, opts: { self?: boolean } = {}) {
  if (target.id === user.employeeId && !(opts.self && user.yetki.genelMudur)) {
    throw new HttpError(403, "Kendi kaydında bu işlemi yapamazsın");
  }
  if (target.id !== user.employeeId && target.genel_mudur) throw new HttpError(403, "Genel müdürün kaydını yalnızca kendisi değiştirir");
  if (target.id !== user.employeeId && target.sirket_yoneticisi && !user.yetki.genelMudur) throw new HttpError(403, ADMIN_PROTECTED);
  if (!covers(user.yetki, yetki, target.birim_id)) throw new HttpError(403, KAPSAM_DISI);
}

async function unitRow(db: Pick<Db, "execute">, id: string) {
  return one<{ id: string; ad: string; tur: string; ust_birim_id: string | null; yonetici_id: string | null }>(
    db,
    sql`SELECT id, ad, tur, ust_birim_id, yonetici_id FROM org_units WHERE id = ${id}::uuid`,
  );
}

async function officeId(db: Pick<Db, "execute">, kod: string | null): Promise<number | null> {
  if (kod === null) return null;
  const o = await one<{ id: number }>(db, sql`SELECT id FROM offices WHERE kod = ${kod}`);
  if (!o) throw new HttpError(400, `Ofis bulunamadı: ${kod}`);
  return o.id;
}

/** İşe almanın veritabanı dışı ve yetki denetimleri (tekli ve toplu işe alma). E-posta tekrarı ayrı denetlenir. */
async function checkHire(db: Db, u: AuthUser, b: EmployeeCreate): Promise<void> {
  const unit = await unitRow(db, b.birim_id);
  if (!unit) throw new HttpError(404, "Birim bulunamadı");
  if (unit.tur === "SIRKET") throw new HttpError(400, "Çalışan doğrudan şirkete bağlanamaz; bir departman ya da ekip seçilmeli");
  if (!covers(u.yetki, "PERSONEL_EKLE", unit.id)) throw new HttpError(403, "Bu birime personel ekleme yetkin yok");
  // Outside the first company nobody is made an employee without their consent: they accept an invitation.
  if (currentCompany() !== HOME_COMPANY) throw new HttpError(403, "Bu şirkete kişiler davetle katılır; e-posta adresine davet gönder");
  if (!validTimeZone(b.saat_dilimi)) throw new HttpError(400, `Geçersiz saat dilimi: ${b.saat_dilimi}`);
  checkHours(b.mesai_baslangic, b.mesai_bitis);
}

/**
 * Serbest uzmanın ve pazarlamacının mesaisi, mola hakkı ve esnek mesaisi yoktur: işe alırken bu alanlar
 * (varsayılanları dahil) yok sayılır. Toplu işe almada tek bir dosya türleri birlikte taşıyabilsin diye hata verilmez.
 */
function hireFields(b: EmployeeCreate): EmployeeCreate {
  return b.calisma_turu !== "TAM_ZAMANLI" ? { ...b, mesai_baslangic: null, mesai_bitis: null, esnek_mesai: false, gunluk_mola_dk: null } : b;
}

/** Personeli ekler: P-0001 numarası, birim üyeliği (işe giriş gününden), denetim kaydı. */
async function insertHire(tx: Tx, u: AuthUser, girdi: EmployeeCreate): Promise<{ id: string; no: string }> {
  const b = hireFields(girdi);
  const eposta = b.eposta.toLowerCase();
  const ise = b.ise_giris ?? businessDayOf(new Date(), b.saat_dilimi);
  const id = randomUUID();
  const ofis = await officeId(tx, b.ofis_kodu);
  const no = await nextNumber(tx, "P");
  await tx.execute(sql`
    INSERT INTO employees (id, crm_personel_id, ad_soyad, eposta, office_id, calisma_turu, sehir, ulke, saat_dilimi,
      mesai_baslangic, mesai_bitis, calisma_gunleri, esnek_mesai, ise_giris, gunluk_mola_dk, aktif)
    VALUES (${id}, ${no}, ${b.ad_soyad}, ${eposta}, ${ofis}, ${b.calisma_turu}, ${b.sehir}, ${b.ulke}, ${b.saat_dilimi},
      ${b.mesai_baslangic}::time, ${b.mesai_bitis}::time, ${sql.param([...new Set(b.calisma_gunleri)].sort())}::smallint[],
      ${b.esnek_mesai}, ${ise}::date, ${b.gunluk_mola_dk}, true)`);
  await tx.execute(sql`INSERT INTO unit_memberships (employee_id, unit_id, baslangic) VALUES (${id}, ${b.birim_id}, ${ise}::date)`);
  await audit(tx, u.employeeId, "PERSONEL_EKLE", `employee:${id}`, { ...b, eposta, ise_giris: ise, personel_no: no });
  return { id, no };
}

/** Kişiyi bir birime bugünden (yerel) itibaren taşır; açık üyelik bugün başladıysa yerinde değiştirilir. */
async function moveToUnit(tx: Tx, employeeId: string, unitId: string, bugun: string) {
  const open = await one<{ unit_id: string; baslangic: string }>(
    tx,
    sql`SELECT unit_id, baslangic::text FROM unit_memberships WHERE employee_id = ${employeeId} AND bitis IS NULL`,
  );
  if (open?.unit_id === unitId) return;
  if (open && open.baslangic >= bugun) {
    await tx.execute(sql`UPDATE unit_memberships SET unit_id = ${unitId} WHERE employee_id = ${employeeId} AND bitis IS NULL`);
    return;
  }
  if (open) await tx.execute(sql`UPDATE unit_memberships SET bitis = ${bugun}::date WHERE employee_id = ${employeeId} AND bitis IS NULL`);
  await tx.execute(sql`INSERT INTO unit_memberships (employee_id, unit_id, baslangic) VALUES (${employeeId}, ${unitId}, ${bugun}::date)`);
}

function checkHours(baslangic: string | null, bitis: string | null) {
  if ((baslangic === null) !== (bitis === null)) throw new HttpError(400, "Mesai başlangıcı ve bitişi birlikte verilmeli");
}

/** Yetki verenin bu yetkiyi bu kapsamda (null: şirket) verip geri alabilmesi. */
function canGrant(p: Permissions, yetki: Permission, birim: string | null): boolean {
  return covers(p, yetki, birim);
}

function assertGrant(user: AuthUser, target: EmpRow, yetkiler: readonly Permission[], birim: string | null) {
  if (target.id === user.employeeId) throw new HttpError(403, "Kendi yetkilerini değiştiremezsin");
  if (target.genel_mudur) throw new HttpError(403, "Genel müdürün yetkileri değiştirilemez");
  if (target.sirket_yoneticisi) throw new HttpError(403, "Yönetici her yetkiye sahiptir; önce yöneticiliğini kaldır");
  if (!covers(user.yetki, "YETKI_VER", target.birim_id)) throw new HttpError(403, KAPSAM_DISI);
  for (const y of yetkiler) {
    if (birim !== null && COMPANY_ONLY_PERMISSIONS.includes(y)) throw new HttpError(400, `${y} yalnızca şirket genelinde verilir`);
    if (!canGrant(user.yetki, y, birim)) {
      throw new HttpError(403, `${y} yetkisini bu kapsamda veremezsin: yalnızca kendi sahip olduğun yetkiyi kendi kapsamında verebilirsin`);
    }
  }
}

export const manageRoutes = (db: Db, auth: UserAuthOptions | null): FastifyPluginAsyncZod =>
  async (app) => {
    app.addHook("preHandler", requireUser(db, auth));
    const bugunOf = (tz: string) => businessDayOf(new Date(), tz);

    app.get(
      "/manage/me",
      { schema: { tags, summary: "Oturumdaki kişinin etkin yetkileri", security, response: { 200: ManageMeResponse, ...errors } } },
      async (req) => {
        const u = req.authUser!;
        const kisi = await one<{ calisma_turu: CalismaTuru }>(db, sql`SELECT calisma_turu FROM employees WHERE id = ${u.employeeId}`);
        const sirket = (await one<{ id: string; ad: string; tur: CompanyKind }>(db, sql`SELECT id, ad, tur FROM companies WHERE id = gtts_varsayilan_sirket()`))!;
        return {
          employee_id: u.employeeId,
          genel_mudur: u.yetki.genelMudur,
          sahip: await isCompanyHead(db, u.employeeId),
          calisma_turu: kisi?.calisma_turu ?? "TAM_ZAMANLI",
          yetkiler: toScopes(u.yetki),
          sirket: { ...sirket, ana: sirket.id === HOME_COMPANY },
        };
      },
    );

    app.get(
      "/manage/audit",
      {
        schema: {
          tags,
          summary: "Denetim kaydı (genel müdür ve şirket geneli İK)",
          description: "Yönetim değişiklikleri, onaylar ve rapor çıktıları; en yeniden eskiye. `kisi` yapan ya da hedef olan kişiyi süzer.",
          security,
          querystring: AuditQuery,
          response: { 200: AuditResponse, ...errors },
        },
      },
      async (req) => {
        const u = req.authUser!;
        if (!u.yetki.genelMudur && !covers(u.yetki, "IK", null)) throw new HttpError(403, "Denetim kaydını yalnızca genel müdür ve İK görür");
        const q = req.query;
        const kosul = [
          q.from ? sql`a.zaman >= (${q.from}::date)::timestamptz - interval '14 hours'` : sql`true`,
          q.to ? sql`a.zaman < (${q.to}::date + 1)::timestamptz + interval '14 hours'` : sql`true`,
          q.islem ? sql`a.islem = ${q.islem}` : sql`true`,
          q.kisi ? sql`(a.yapan = ${q.kisi}::uuid OR a.hedef = ${`employee:${q.kisi}`} OR a.ayrinti->>'calisan' = ${q.kisi})` : sql`true`,
          q.once ? sql`a.id < ${q.once}` : sql`true`,
        ];
        const rows = await queryRows<{
          id: string;
          zaman: Date;
          yapan: string;
          yapan_ad: string | null;
          yapan_no: string | null;
          islem: string;
          hedef: string;
          hedef_id: string | null;
          hedef_ad: string | null;
          ayrinti: unknown;
        }>(
          db,
          sql`SELECT a.id, a.zaman, a.yapan, y.ad_soyad AS yapan_ad, y.crm_personel_id AS yapan_no, a.islem, a.hedef,
                     h.id AS hedef_id, h.ad_soyad AS hedef_ad, a.ayrinti
              FROM audit_log a
              LEFT JOIN employees y ON y.id = a.yapan
              LEFT JOIN employees h
                ON h.id::text = COALESCE(CASE WHEN a.hedef LIKE 'employee:%' THEN substr(a.hedef, 10) END, a.ayrinti->>'calisan')
              WHERE ${sql.join(kosul, sql` AND `)}
              ORDER BY a.id DESC
              LIMIT ${q.limit + 1}`,
        );
        const sayfa = rows.slice(0, q.limit);
        const islemler = await queryRows<{ islem: string }>(db, sql`SELECT DISTINCT islem FROM audit_log ORDER BY islem`);
        return {
          kayitlar: sayfa.map((r) => ({
            id: Number(r.id),
            zaman: r.zaman.toISOString(),
            yapan: { id: r.yapan, ad: r.yapan === PLATFORM_ACTOR ? PLATFORM_ACTOR_NAME : r.yapan_ad, crm_personel_id: r.yapan_no },
            islem: r.islem,
            hedef: r.hedef,
            hedef_kisi: r.hedef_id ? { id: r.hedef_id, ad: r.hedef_ad } : null,
            ayrinti: r.ayrinti,
          })),
          sonraki: rows.length > q.limit ? Number(sayfa.at(-1)!.id) : null,
          islemler: islemler.map((r) => r.islem),
        };
      },
    );

    // ---- Personel ----

    app.get(
      "/manage/employees",
      {
        schema: {
          tags,
          summary: "Personel listesi (PERSONEL_GORUNTULE kapsamı)",
          security,
          querystring: ManagedEmployeesQuery,
          response: { 200: ManagedEmployeesResponse, ...errors },
        },
      },
      async (req) => {
        const u = req.authUser!;
        if (!hasAny(u.yetki, "PERSONEL_GORUNTULE")) throw new HttpError(403, "Personel listesini görme yetkin yok");
        const durum = req.query.durum;
        const filtre = durum === "aktif" ? sql`e.aktif` : durum === "ayrilan" ? sql`NOT e.aktif` : sql`true`;
        const rows = await queryRows<EmpRow>(db, employeeQuery(filtre));
        // Kendisi her zaman listede; diğerleri birimi kapsamdaysa.
        return { personel: rows.filter((r) => r.id === u.employeeId || covers(u.yetki, "PERSONEL_GORUNTULE", r.birim_id)).map(toEmployee) };
      },
    );

    app.post(
      "/manage/employees",
      {
        schema: {
          tags,
          summary: "İşe al (birimi kapsayan PERSONEL_EKLE)",
          description: "Personel numarası (giriş kimliği) P-0001 biçiminde üretilir. Kişi aynı gün giriş yapabilir ve ajanı kurabilir.",
          security,
          body: EmployeeCreate,
          response: { 201: ManagedEmployee, ...errors },
        },
      },
      async (req, reply) => {
        const u = req.authUser!;
        const b = req.body;
        await checkHire(db, u, b);
        const id = await db
          .transaction(async (tx) => {
            if (await one(tx, sql`SELECT 1 FROM employees WHERE lower(eposta) = ${b.eposta.toLowerCase()}`)) {
              throw new HttpError(409, EPOSTA_KAYITLI);
            }
            return (await insertHire(tx, u, b)).id;
          })
          .catch(epostaCakismasi(EPOSTA_KAYITLI));
        return reply.code(201).send(toEmployee((await loadEmployee(db, id))!));
      },
    );

    app.post(
      "/manage/employees/import",
      {
        schema: {
          tags,
          summary: "Toplu işe al (Excel/CSV): önce doğrula, sonra hepsini birden ekle",
          description:
            "Her satır işe alma kurallarıyla doğrulanır (birimi kapsayan PERSONEL_EKLE, geçerli ofis, saat dilimi ve mesai; " +
            "e-posta ne kayıtlı ne de dosyada tekrarlı). `uygula: false` yalnızca doğrular. `uygula: true` ve hatasız ise " +
            "hepsi tek işlemde eklenir; bir satır bile hatalıysa kimse eklenmez.",
          security,
          body: EmployeeImport,
          response: { 200: EmployeeImportResponse, ...errors },
        },
      },
      async (req) => {
        const u = req.authUser!;
        const { kisiler, uygula } = req.body;
        const kayitli = new Set(
          (
            await queryRows<{ e: string }>(
              db,
              sql`SELECT lower(eposta) AS e FROM employees WHERE lower(eposta) = ANY(${sql.param(kisiler.map((k) => k.eposta.toLowerCase()))}::text[])`,
            )
          ).map((r) => r.e),
        );
        const gorulen = new Map<string, number>();
        const satirlar: EmployeeImportResponse["satirlar"] = [];
        for (const [sira, k] of kisiler.entries()) {
          const e = k.eposta.toLowerCase();
          let hata: string | null = null;
          try {
            await checkHire(db, u, k);
            if (kayitli.has(e)) hata = EPOSTA_KAYITLI;
            else if (gorulen.has(e)) hata = `E-posta dosyada tekrarlı (${gorulen.get(e)! + 1}. satır)`;
            else if (k.ofis_kodu !== null) await officeId(db, k.ofis_kodu);
          } catch (err) {
            if (!(err instanceof HttpError)) throw err;
            hata = err.message;
          }
          if (!gorulen.has(e)) gorulen.set(e, sira);
          satirlar.push({ sira, durum: hata ? "HATA" : "HAZIR", hata, personel_no: null });
        }
        if (!uygula || satirlar.some((r) => r.durum === "HATA")) return { uygulandi: false, satirlar };
        await db
          .transaction(async (tx) => {
            for (const [sira, k] of kisiler.entries()) {
              const { no } = await insertHire(tx, u, k);
              satirlar[sira] = { sira, durum: "EKLENDI", hata: null, personel_no: no };
            }
            await audit(tx, u.employeeId, "PERSONEL_TOPLU_EKLE", `employees:${kisiler.length}`, { personel_no: satirlar.map((r) => r.personel_no) });
          })
          .catch(epostaCakismasi(EPOSTA_KAYITLI));
        return { uygulandi: true, satirlar };
      },
    );

    app.patch(
      "/manage/employees/:id",
      {
        schema: {
          tags,
          summary: "Personel kartını, mesaisini ya da mola hakkını değiştir",
          description:
            "Ad, e-posta, birim, ofis, şehir: PERSONEL_DUZENLE (birim değişirse yeni birim de kapsamda olmalı). Çalışma türü, " +
            "mesai saatleri, çalışma günleri, ülke, saat dilimi: MESAI_DUZENLE. Günlük mola hakkı: MOLA_DUZENLE. Birim " +
            "değişikliği bugünden geçerlidir. Serbest uzmana ve pazarlamacıya mesai ya da mola hakkı verilemez (400). SERBEST'e " +
            "ya da PAZARLAMACI'ya geçişte mesai, mola hakkı ve bugünden sonraki vardiya atamaları silinir; etkin cihazı olan kişi " +
            "önce cihazını sildirmelidir (409). Pazarlamacıya geçişte kişinin görev kartı, onay bekleyen iş beyanı ya da " +
            "üstlendiği Açık Görevi olmamalıdır (409).",
          security,
          params: ManagedEmployeeParams,
          body: EmployeeUpdate,
          response: { 200: ManagedEmployee, ...errors },
        },
      },
      async (req) => {
        const u = req.authUser!;
        const b = req.body;
        const t = await loadEmployee(db, req.params.id);
        if (!t) throw new HttpError(404, "Çalışan bulunamadı");
        if (!t.aktif) throw new HttpError(409, "Ayrılmış personelin kartı değiştirilemez");
        const kart = b.ad_soyad !== undefined || b.eposta !== undefined || b.birim_id !== undefined || b.ofis_kodu !== undefined || b.sehir !== undefined;
        const mesai = b.mesai_baslangic !== undefined || b.mesai_bitis !== undefined || b.calisma_gunleri !== undefined || b.esnek_mesai !== undefined || b.ulke !== undefined || b.saat_dilimi !== undefined || b.calisma_turu !== undefined;
        if (kart) requireTarget(u, t, "PERSONEL_DUZENLE", { self: true });
        // The email is the sign-in: outside the first company it only comes from an accepted invitation.
        if (b.eposta !== undefined && b.eposta.toLowerCase() !== t.eposta?.toLowerCase() && currentCompany() !== HOME_COMPANY) {
          throw new HttpError(403, "E-posta değiştirilemez; kişi yeni EKYP hesabıyla davet edilmeli");
        }
        if (mesai) requireTarget(u, t, "MESAI_DUZENLE", { self: true });
        if (b.gunluk_mola_dk !== undefined) requireTarget(u, t, "MOLA_DUZENLE", { self: true });

        let yeniBirim: string | null = null;
        if (b.birim_id !== undefined && b.birim_id !== t.birim_id) {
          const unit = await unitRow(db, b.birim_id);
          if (!unit) throw new HttpError(404, "Birim bulunamadı");
          if (unit.tur === "SIRKET") throw new HttpError(400, "Çalışan doğrudan şirkete bağlanamaz");
          if (!covers(u.yetki, "PERSONEL_DUZENLE", unit.id)) throw new HttpError(403, "Yeni birim yetkinin kapsamında değil");
          yeniBirim = unit.id;
        }
        const tz = b.saat_dilimi ?? t.saat_dilimi;
        if (b.saat_dilimi !== undefined && !validTimeZone(tz)) throw new HttpError(400, `Geçersiz saat dilimi: ${tz}`);
        const tur = b.calisma_turu ?? t.calisma_turu;
        // Serbest uzman ve pazarlamacı izlenmez: mesaisi, mola hakkı ve vardiyası olmaz.
        const serbestlesir = tur !== "TAM_ZAMANLI" && t.calisma_turu === "TAM_ZAMANLI";
        if (tur === "SERBEST") {
          if ((b.mesai_baslangic ?? null) !== null || (b.mesai_bitis ?? null) !== null) {
            throw new HttpError(400, "Serbest uzmanın mesaisi olmaz: çalışma saati zorunluluğu gizli işçilik sayılır");
          }
          if ((b.gunluk_mola_dk ?? null) !== null) throw new HttpError(400, "Serbest uzmana mola hakkı tanımlanmaz");
          if (b.esnek_mesai === true) throw new HttpError(400, "Serbest uzmanın mesaisi olmaz");
        } else if (tur === "PAZARLAMACI") {
          if ((b.mesai_baslangic ?? null) !== null || (b.mesai_bitis ?? null) !== null || b.esnek_mesai === true) {
            throw new HttpError(400, "Pazarlamacının mesaisi olmaz: şirket dışından, kendi saatinde çalışır");
          }
          if ((b.gunluk_mola_dk ?? null) !== null) throw new HttpError(400, "Pazarlamacıya mola hakkı tanımlanmaz");
        } else {
          checkHours(b.mesai_baslangic !== undefined ? b.mesai_baslangic : t.mesai_baslangic, b.mesai_bitis !== undefined ? b.mesai_bitis : t.mesai_bitis);
        }
        if (tur === "PAZARLAMACI" && t.calisma_turu !== "PAZARLAMACI") {
          const acik = await one<{ kart: number; beyan: number }>(db, sql`
            SELECT (SELECT count(*)::int FROM tasks WHERE atanan_id = ${t.id} AND durum = 'ACIK') AS kart,
                   (SELECT count(*)::int FROM work_declarations WHERE employee_id = ${t.id} AND durum IN ('TASLAK', 'BEKLIYOR')) AS beyan`);
          if (acik && acik.kart > 0) {
            throw new HttpError(409, "Pazarlamacıya görev kartı atanmaz: önce kişinin açık kartlarını kapat ya da başkasına ata");
          }
          if (acik && acik.beyan > 0) throw new HttpError(409, "Kişinin taslakta ya da onay bekleyen iş beyanı var: önce sonuçlansın");
        }
        if (serbestlesir) {
          const cihaz = await one<{ n: number }>(
            db,
            sql`SELECT count(*)::int AS n FROM devices WHERE employee_id = ${t.id} AND silinme_zamani IS NULL`,
          );
          if (cihaz && cihaz.n > 0) {
            throw new HttpError(
              409,
              `Bu kişinin kayıtlı ${cihaz.n} cihazı var: serbest uzman ve pazarlamacı masaüstü uygulamasını kullanmaz. Önce Sistem → Cihazlar'dan cihazı silin.`,
            );
          }
        }

        const BASKASINDA = "Bu e-posta adresiyle kayıtlı başka bir personel var";
        await db
          .transaction(async (tx) => {
            if (b.eposta !== undefined) {
              const e = b.eposta.toLowerCase();
              if (await one(tx, sql`SELECT 1 FROM employees WHERE lower(eposta) = ${e} AND id <> ${t.id}`)) {
                throw new HttpError(409, BASKASINDA);
              }
            }
            const ofis = b.ofis_kodu !== undefined ? await officeId(tx, b.ofis_kodu) : undefined;
            const set: ReturnType<typeof sql>[] = [];
            if (b.ad_soyad !== undefined) set.push(sql`ad_soyad = ${b.ad_soyad}`);
            if (b.eposta !== undefined) set.push(sql`eposta = ${b.eposta.toLowerCase()}`);
            if (ofis !== undefined) set.push(sql`office_id = ${ofis}`);
            if (b.sehir !== undefined) set.push(sql`sehir = ${b.sehir}`);
            if (b.calisma_turu !== undefined) set.push(sql`calisma_turu = ${b.calisma_turu}`);
            if (serbestlesir) {
              set.push(sql`mesai_baslangic = NULL`, sql`mesai_bitis = NULL`, sql`gunluk_mola_dk = NULL`, sql`esnek_mesai = false`);
            }
            if (b.ulke !== undefined) set.push(sql`ulke = ${b.ulke}`);
            if (b.saat_dilimi !== undefined) set.push(sql`saat_dilimi = ${b.saat_dilimi}`);
            // Serbestleşirken mesai alanları yukarıda boşaltıldı; gövdedeki (boş) değerler ikinci kez atanmaz.
            if (b.mesai_baslangic !== undefined && !serbestlesir) set.push(sql`mesai_baslangic = ${b.mesai_baslangic}::time`);
            if (b.mesai_bitis !== undefined && !serbestlesir) set.push(sql`mesai_bitis = ${b.mesai_bitis}::time`);
            if (b.calisma_gunleri !== undefined) set.push(sql`calisma_gunleri = ${sql.param([...new Set(b.calisma_gunleri)].sort())}::smallint[]`);
            if (b.esnek_mesai !== undefined && !serbestlesir) set.push(sql`esnek_mesai = ${b.esnek_mesai}`);
            if (b.gunluk_mola_dk !== undefined && !serbestlesir) set.push(sql`gunluk_mola_dk = ${b.gunluk_mola_dk}`);
            if (set.length) await tx.execute(sql`UPDATE employees SET ${sql.join(set, sql`, `)} WHERE id = ${t.id}`);
            if (serbestlesir) {
              await tx.execute(sql`DELETE FROM shift_assignments WHERE employee_id = ${t.id} AND tarih >= ${bugunOf(tz)}::date`);
            }
            if (yeniBirim) await moveToUnit(tx, t.id, yeniBirim, bugunOf(tz));
            // Serbest uzmanlık iş sözleşmesi değildir: tam zamanlıya dönenin izin kıdemi bugünden sayılır; daha önceki tam
            // zamanlı döneminden dolmuş kıdem yılları korunur (İş Kanunu m.54), yarım kalan yıl sayılmaz.
            let kidem: string | null = null;
            if (t.calisma_turu !== "TAM_ZAMANLI" && tur === "TAM_ZAMANLI") {
              const [k] = await rowsOf<{ k: string }>(tx, sql`
                UPDATE employees e SET izin_kidem_baslangic = (${bugunOf(tz)}::date - make_interval(years => coalesce(
                  (SELECT max(l.hak_edis_yili) FROM leave_balances l WHERE l.employee_id = e.id AND l.hareket = 'HAK_EDIS'), 0)::int))::date
                WHERE id = ${t.id} RETURNING izin_kidem_baslangic::text AS k`);
              kidem = k?.k ?? null;
            }
            const onceki = Object.fromEntries(
              Object.keys(b).map((k) => [k, k === "birim_id" ? t.birim_id : (t as unknown as Record<string, unknown>)[k] ?? null]),
            );
            await audit(tx, u.employeeId, "PERSONEL_DUZENLE", `employee:${t.id}`, { yeni: b, onceki, ...(kidem ? { izin_kidem_baslangic: kidem } : {}) });
          })
          .catch(epostaCakismasi(BASKASINDA));
        return toEmployee((await loadEmployee(db, t.id))!);
      },
    );

    app.post(
      "/manage/employees/:id/terminate",
      {
        schema: {
          tags,
          summary: "İşten çıkar (PERSONEL_CIKAR); ileri tarihli çıkış planlar",
          description:
            "Ayrılış tarihi bugün ya da geçmişse kişi hemen pasifleşir: sisteme giremez, ajanının kayıtları reddedilir, ekip üyeliği " +
            "ayrılış tarihinde kapanır. İleri tarihse (en fazla bir yıl) çıkış planlanır: kişi o günün sonuna kadar aktif kalır, " +
            "`ayrilis` alanında görünür; gün bitince günlük iş pasifleştirir. Planlı çıkış yeniden gönderilerek değiştirilir, " +
            "DELETE ile geri alınır. Verisi saklama süresi dolana kadar kalır. Yöneticisi olduğu birim varsa önce yeni yönetici atanmalıdır.",
          security,
          params: ManagedEmployeeParams,
          body: EmployeeTerminate,
          response: { 200: ManagedEmployee, ...errors },
        },
      },
      async (req) => {
        const u = req.authUser!;
        const t = await loadEmployee(db, req.params.id);
        if (!t) throw new HttpError(404, "Çalışan bulunamadı");
        if (!t.aktif) throw new HttpError(409, "Bu kişi zaten ayrılmış");
        requireTarget(u, t, "PERSONEL_CIKAR");
        const bugun = bugunOf(t.saat_dilimi);
        if (req.body.ayrilis > addDays(bugun, 366)) throw new HttpError(400, "Ayrılış tarihi en fazla bir yıl sonrası olabilir");
        if (t.ise_giris && req.body.ayrilis < t.ise_giris) throw new HttpError(400, "Ayrılış tarihi işe giriş tarihinden önce olamaz");
        if (t.yonettigi.length) {
          throw new HttpError(409, `Önce yöneticisi olduğu birimlere yeni yönetici atanmalı: ${t.yonettigi.map((y) => y.ad).join(", ")}`);
        }
        if (req.body.ayrilis > bugun) {
          // İleri tarihli çıkış: kişi aktif kalır, ayrılış günü bitince günlük iş pasifleştirir (jobs/daily-compute.ts).
          await db.transaction(async (tx) => {
            await tx.execute(sql`UPDATE employees SET ayrilis = ${req.body.ayrilis}::date WHERE id = ${t.id}`);
            await audit(tx, u.employeeId, "PERSONEL_CIKIS_PLANI", `employee:${t.id}`, { ...req.body, onceki: t.ayrilis });
          });
          return toEmployee((await loadEmployee(db, t.id))!);
        }
        await db.transaction(async (tx) => {
          await tx.execute(sql`UPDATE employees SET ayrilis = ${req.body.ayrilis}::date, aktif = false, sirket_yoneticisi = false WHERE id = ${t.id}`);
          await tx.execute(sql`
            UPDATE unit_memberships SET bitis = greatest(${req.body.ayrilis}::date + 1, baslangic + 1)
            WHERE employee_id = ${t.id} AND bitis IS NULL`);
          await tx.execute(sql`UPDATE offices SET mudur_id = NULL WHERE mudur_id = ${t.id}`);
          await tx.execute(sql`
            UPDATE delegations SET iptal_zamani = now()
            WHERE (veren_id = ${t.id} OR vekil_id = ${t.id}) AND iptal_zamani IS NULL AND bitis > now()`);
          await audit(tx, u.employeeId, "PERSONEL_CIKAR", `employee:${t.id}`, req.body);
        });
        return toEmployee((await loadEmployee(db, t.id))!);
      },
    );

    app.delete(
      "/manage/employees/:id/terminate",
      {
        schema: {
          tags,
          summary: "Planlanmış (ileri tarihli) işten çıkışı geri al (PERSONEL_CIKAR)",
          description:
            "Gövde yoktur. Ayrılış tarihi kaldırılır, kişi aktif kalır; yanıt güncel personel kaydıdır. Planlanmış çıkış yoksa " +
            "ya da kişi zaten ayrılmışsa 409.",
          security,
          params: ManagedEmployeeParams,
          response: { 200: ManagedEmployee, ...errors },
        },
      },
      async (req) => {
        const u = req.authUser!;
        const t = await loadEmployee(db, req.params.id);
        if (!t) throw new HttpError(404, "Çalışan bulunamadı");
        if (!t.aktif) throw new HttpError(409, "Bu kişi zaten ayrılmış");
        requireTarget(u, t, "PERSONEL_CIKAR");
        if (!t.ayrilis) throw new HttpError(409, "Planlanmış bir ayrılış yok");
        await db.transaction(async (tx) => {
          const res = await tx.execute(sql`UPDATE employees SET ayrilis = NULL WHERE id = ${t.id} AND aktif AND ayrilis IS NOT NULL`);
          if (!res.rowCount) throw new HttpError(409, "Planlanmış bir ayrılış yok");
          await audit(tx, u.employeeId, "PERSONEL_CIKIS_IPTAL", `employee:${t.id}`, { ayrilis: t.ayrilis });
        });
        return toEmployee((await loadEmployee(db, t.id))!);
      },
    );

    // ---- Birimler ----

    app.get(
      "/manage/units",
      { schema: { tags, summary: "Organizasyon birimleri (ağaç, düz liste)", security, response: { 200: ManagedUnitsResponse, ...errors } } },
      async (req) => {
        const u = req.authUser!;
        if (!(["PERSONEL_GORUNTULE", "BIRIM_YONET", "YETKI_VER", "PERSONEL_EKLE"] as const).some((y) => hasAny(u.yetki, y))) {
          throw new HttpError(403, "Organizasyonu görme yetkin yok");
        }
        return { birimler: await unitList(db) };
      },
    );

    const requireManager = async (tx: Pick<Db, "execute">, yoneticiId: string | null) => {
      if (yoneticiId === null) return;
      const m = await one<{ aktif: boolean; ayrilis: string | null }>(tx, sql`SELECT aktif, ayrilis::text FROM employees WHERE id = ${yoneticiId}`);
      if (!m?.aktif) throw new HttpError(400, "Yönetici aktif bir çalışan olmalı");
      if (m.ayrilis) throw new HttpError(400, "Ayrılışı planlanmış kişi yönetici yapılamaz");
    };
    /** Kendini birim yöneticisi yapmak (yönetici yetkileri ve ekibin verisi) yalnızca genel müdüre açıktır; vekili de yapamaz. */
    const noSelfAppointment = async (u: AuthUser, yoneticiId: string | null | undefined) => {
      if (yoneticiId === u.employeeId && !(await isCompanyHead(db, u.employeeId))) {
        throw new HttpError(403, "Kendini birim yöneticisi yapamazsın; bunu genel müdür yapar");
      }
    };

    app.post(
      "/manage/units",
      {
        schema: {
          tags,
          summary: "Birim aç (üst birimi kapsayan BIRIM_YONET)",
          security,
          body: UnitCreate,
          response: { 201: ManagedUnit, ...errors },
        },
      },
      async (req, reply) => {
        const u = req.authUser!;
        const b = req.body;
        const ust = await unitRow(db, b.ust_birim_id);
        if (!ust) throw new HttpError(404, "Üst birim bulunamadı");
        if (!covers(u.yetki, "BIRIM_YONET", ust.id)) throw new HttpError(403, "Bu birimin altına birim açma yetkin yok");
        await noSelfAppointment(u, b.yonetici_id);
        const id = randomUUID();
        await db.transaction(async (tx) => {
          await requireManager(tx, b.yonetici_id);
          const no = await nextNumber(tx, "B");
          await tx.execute(sql`
            INSERT INTO org_units (id, crm_birim_id, ad, tur, ust_birim_id, yonetici_id, gunluk_mola_dk ${b.bosta_esigi_sn !== undefined ? sql`, bosta_esigi_sn` : sql``})
            VALUES (${id}, ${no}, ${b.ad}, ${b.tur}, ${ust.id}, ${b.yonetici_id}, ${b.gunluk_mola_dk} ${b.bosta_esigi_sn !== undefined ? sql`, ${b.bosta_esigi_sn}` : sql``})`);
          await audit(tx, u.employeeId, "BIRIM_EKLE", `org_unit:${id}`, b);
        });
        reply.code(201);
        return (await unitList(db, id))[0]!;
      },
    );

    app.patch(
      "/manage/units/:id",
      {
        schema: {
          tags,
          summary: "Birimi değiştir",
          description:
            "Ad ve üst birim: birimi (ve yeni üst birimi) kapsayan BIRIM_YONET. Yönetici: birimin üst birimini kapsayan BIRIM_YONET " +
            "(şirket biriminin yöneticisi yalnızca genel müdür tarafından). Boşta sayılma eşiği ve günlük mola hakkı: MOLA_DUZENLE.",
          security,
          params: ManagedUnitParams,
          body: UnitUpdate,
          response: { 200: ManagedUnit, ...errors },
        },
      },
      async (req) => {
        const u = req.authUser!;
        const b = req.body;
        const unit = await unitRow(db, req.params.id);
        if (!unit) throw new HttpError(404, "Birim bulunamadı");
        if (b.ad !== undefined && !covers(u.yetki, "BIRIM_YONET", unit.id)) throw new HttpError(403, "Bu birimi değiştirme yetkin yok");
        if (b.ust_birim_id !== undefined && b.ust_birim_id !== unit.ust_birim_id) {
          if (unit.ust_birim_id === null) throw new HttpError(400, "Şirket birimi başka bir birimin altına taşınamaz");
          if (!covers(u.yetki, "BIRIM_YONET", unit.id) || !covers(u.yetki, "BIRIM_YONET", b.ust_birim_id)) {
            throw new HttpError(403, "Birimi bu üst birime taşıma yetkin yok");
          }
        }
        if (b.yonetici_id !== undefined && b.yonetici_id !== unit.yonetici_id) {
          const ok = unit.ust_birim_id === null ? u.yetki.genelMudur && unit.yonetici_id === u.employeeId : covers(u.yetki, "BIRIM_YONET", unit.ust_birim_id);
          if (!ok) throw new HttpError(403, unit.ust_birim_id === null ? "Şirketin yöneticisini yalnızca genel müdür devreder" : "Bu birimin yöneticisini değiştirme yetkin yok");
          await noSelfAppointment(u, b.yonetici_id);
        }
        if ((b.bosta_esigi_sn !== undefined || b.gunluk_mola_dk !== undefined) && !covers(u.yetki, "MOLA_DUZENLE", unit.id)) {
          throw new HttpError(403, "Bu birimin mola kurallarını değiştirme yetkin yok");
        }
        await db.transaction(async (tx) => {
          if (b.ust_birim_id !== undefined && b.ust_birim_id !== unit.ust_birim_id) {
            const ust = await unitRow(tx, b.ust_birim_id);
            if (!ust) throw new HttpError(404, "Üst birim bulunamadı");
            const cycle = await one<{ var: boolean }>(tx, sql`
              WITH RECURSIVE zincir AS (
                SELECT id, ust_birim_id FROM org_units WHERE id = ${ust.id}
                UNION SELECT o.id, o.ust_birim_id FROM org_units o JOIN zincir z ON o.id = z.ust_birim_id
              ) SELECT EXISTS (SELECT 1 FROM zincir WHERE id = ${unit.id}) AS var`);
            if (cycle?.var) throw new HttpError(400, "Birim kendi alt biriminin altına taşınamaz");
          }
          if (b.yonetici_id !== undefined) await requireManager(tx, b.yonetici_id);
          const set: ReturnType<typeof sql>[] = [];
          if (b.ad !== undefined) set.push(sql`ad = ${b.ad}`);
          if (b.ust_birim_id !== undefined) set.push(sql`ust_birim_id = ${b.ust_birim_id}`);
          if (b.yonetici_id !== undefined) set.push(sql`yonetici_id = ${b.yonetici_id}`);
          if (b.bosta_esigi_sn !== undefined) set.push(sql`bosta_esigi_sn = ${b.bosta_esigi_sn}`);
          if (b.gunluk_mola_dk !== undefined) set.push(sql`gunluk_mola_dk = ${b.gunluk_mola_dk}`);
          await tx.execute(sql`UPDATE org_units SET ${sql.join(set, sql`, `)} WHERE id = ${unit.id}`);
          await audit(tx, u.employeeId, "BIRIM_DUZENLE", `org_unit:${unit.id}`, { yeni: b, onceki: unit });
        });
        return (await unitList(db, unit.id))[0]!;
      },
    );

    // ---- Ofisler: öğle arası ----

    app.get(
      "/manage/offices",
      { schema: { tags, summary: "Ofisler ve öğle arası saatleri", security, response: { 200: ManagedOfficesResponse, ...errors } } },
      async () => ({
        ofisler: await queryRows<z.infer<typeof ManagedOfficesResponse>["ofisler"][number]>(
          db,
          sql`SELECT kod, ad, saat_dilimi, to_char(ogle_baslangic, 'HH24:MI') AS ogle_baslangic, to_char(ogle_bitis, 'HH24:MI') AS ogle_bitis
              FROM offices WHERE kod IS NOT NULL ORDER BY ad`,
        ),
      }),
    );

    app.patch(
      "/manage/offices/:kod",
      {
        schema: {
          tags,
          summary: "Ofisin öğle arasını değiştir (şirket genelinde MOLA_DUZENLE)",
          security,
          params: ManagedOfficeParams,
          body: OfficeLunchUpdate,
          response: { 200: Ok, ...errors },
        },
      },
      async (req) => {
        const u = req.authUser!;
        if (!covers(u.yetki, "MOLA_DUZENLE", null)) throw new HttpError(403, "Öğle arasını şirket genelinde MOLA_DUZENLE yetkisi olan değiştirir");
        await db.transaction(async (tx) => {
          const r = await tx.execute(sql`
            UPDATE offices SET ogle_baslangic = ${req.body.ogle_baslangic}::time, ogle_bitis = ${req.body.ogle_bitis}::time
            WHERE kod = ${req.params.kod}`);
          if (!r.rowCount) throw new HttpError(404, "Ofis bulunamadı");
          await audit(tx, u.employeeId, "OFIS_OGLE", `office:${req.params.kod}`, req.body);
        });
        return { tamam: true as const };
      },
    );

    // ---- Yetkiler ----

    app.get(
      "/manage/permissions",
      {
        schema: {
          tags,
          summary: "Yetki şablonları, atamalar ve kaldırılan yetkiler (YETKI_VER kapsamındaki kişiler)",
          security,
          response: { 200: PermissionsResponse, ...errors },
        },
      },
      async (req) => {
        const u = req.authUser!;
        if (!hasAny(u.yetki, "YETKI_VER")) throw new HttpError(403, "Yetki yönetimi için YETKI_VER gerekir");
        const kisiler = await queryRows<{ id: string; birim: string | null }>(
          db,
          sql`SELECT e.id, (SELECT unit_id FROM unit_memberships WHERE employee_id = e.id AND bitis IS NULL ORDER BY baslangic DESC LIMIT 1) AS birim
              FROM employees e WHERE e.aktif`,
        );
        const kapsam = new Set(kisiler.filter((k) => covers(u.yetki, "YETKI_VER", k.birim)).map((k) => k.id));
        const ids = [...kapsam];
        const inList = sql`ARRAY[${sql.join(ids.map((i) => sql`${i}::uuid`).concat(sql`NULL::uuid`), sql`, `)}]`;
        const [sablonlar, atamalar, kaldirilanlar] = await Promise.all([
          queryRows<PermissionTemplate>(db, sql`SELECT id, ad, aciklama, yetkiler FROM permission_templates ORDER BY ad`),
          queryRows<{ id: string; employee_id: string; sablon_id: string | null; yetki: Permission | null; birim_id: string | null; birim_ad: string | null; veren_id: string | null; veren_ad: string | null; zaman: Date }>(
            db,
            sql`SELECT a.id, a.employee_id, a.template_id AS sablon_id, a.yetki, a.birim_id, b.ad AS birim_ad, a.veren_id, v.ad_soyad AS veren_ad, a.zaman
                FROM permission_assignments a LEFT JOIN org_units b ON b.id = a.birim_id LEFT JOIN employees v ON v.id = a.veren_id
                WHERE a.employee_id = ANY(${inList}) ORDER BY a.zaman`,
          ),
          queryRows<{ employee_id: string; yetki: Permission }>(db, sql`SELECT employee_id, yetki FROM permission_revokes WHERE employee_id = ANY(${inList})`),
        ]);
        return {
          sablonlar,
          atamalar: atamalar.map((a) => ({
            id: a.id, employee_id: a.employee_id, sablon_id: a.sablon_id, yetki: a.yetki,
            birim: a.birim_id ? { id: a.birim_id, ad: a.birim_ad } : null,
            veren: a.veren_id ? { id: a.veren_id, ad: a.veren_ad } : null,
            zaman: a.zaman.toISOString(),
          })),
          kaldirilanlar,
        };
      },
    );

    app.get(
      "/manage/employees/:id/permissions",
      {
        schema: {
          tags,
          summary: "Bir kişinin etkin yetkileri ve kaynakları",
          security,
          params: ManagedEmployeeParams,
          response: { 200: EmployeePermissionsResponse, ...errors },
        },
      },
      async (req) => {
        const u = req.authUser!;
        const t = await loadEmployee(db, req.params.id);
        if (!t) throw new HttpError(404, "Çalışan bulunamadı");
        if (t.id !== u.employeeId && !covers(u.yetki, "YETKI_VER", t.birim_id) && !covers(u.yetki, "PERSONEL_GORUNTULE", t.birim_id)) {
          throw new HttpError(403, KAPSAM_DISI);
        }
        // CRM token rolleri yalnızca kişinin kendi oturumunda bilinir; başkası için SyncHUB'daki kaynaklar gösterilir.
        const p = t.id === u.employeeId ? u.yetki : await loadPermissions(db, t.id);
        return { employee_id: t.id, genel_mudur: p.genelMudur, yetkiler: toScopes(p) };
      },
    );

    app.put(
      "/manage/employees/:id/admin",
      {
        schema: {
          tags,
          summary: "Kişiyi ekibin yöneticisi yap ya da yöneticiliğini kaldır (ekibin sahibi ve yöneticileri)",
          description: "Yönetici, ekibin sahibi gibi her yetkiye şirket genelinde sahiptir ve herkesin çalışma kaydını görür; ekibi devredemez.",
          security,
          params: ManagedEmployeeParams,
          body: EmployeeAdminSet,
          response: { 200: ManagedEmployee, ...errors },
        },
      },
      async (req) => {
        const u = req.authUser!;
        if (!u.yetki.genelMudur) throw new HttpError(403, "Yöneticileri yalnızca ekibin sahibi ve yöneticileri belirler");
        if (req.params.id === u.employeeId) throw new HttpError(403, "Kendi yöneticiliğini değiştiremezsin");
        const [sirket] = await queryRows<{ tur: CompanyKind }>(db, sql`SELECT tur FROM companies WHERE id = gtts_sirket()`);
        if (sirket?.tur === "KISISEL") throw new HttpError(403, "Kişisel alanda yönetici olmaz");
        await db.transaction((tx) => setCompanyAdmin(tx, req.params.id, req.body.yonetici, u.employeeId));
        return toEmployee((await loadEmployee(db, req.params.id))!);
      },
    );

    const templateById = async (id: string) =>
      (await queryRows<PermissionTemplate>(db, sql`SELECT id, ad, aciklama, yetkiler FROM permission_templates WHERE id = ${id}::uuid`))[0];

    app.post(
      "/manage/permissions/assignments",
      {
        schema: {
          tags,
          summary: "Kişiye şablon ya da tek yetki ver (YETKI_VER; yalnızca sahip olduğun yetkiyi kendi kapsamında)",
          security,
          body: PermissionAssignmentCreate,
          response: { 201: z.object({ id: z.uuid() }), ...errors },
        },
      },
      async (req, reply) => {
        const u = req.authUser!;
        const b = req.body;
        const t = await loadEmployee(db, b.employee_id);
        if (!t?.aktif) throw new HttpError(404, "Aktif çalışan bulunamadı");
        let yetkiler: Permission[];
        if (b.sablon_id) {
          const s = await templateById(b.sablon_id);
          if (!s) throw new HttpError(404, "Şablon bulunamadı");
          yetkiler = s.yetkiler;
        } else yetkiler = [b.yetki!];
        if (b.birim_id !== null && !(await unitRow(db, b.birim_id))) throw new HttpError(404, "Birim bulunamadı");
        // Birim kapsamıyla verilen şablonda yalnızca şirket genelinde anlamlı yetki (IK vb.) varsa reddedilir.
        assertGrant(u, t, yetkiler, b.birim_id);
        const id = randomUUID();
        await db.transaction(async (tx) => {
          await tx.execute(sql`
            INSERT INTO permission_assignments (id, employee_id, template_id, yetki, birim_id, veren_id)
            VALUES (${id}, ${t.id}, ${b.sablon_id ?? null}, ${b.yetki ?? null}, ${b.birim_id}, ${u.employeeId})`);
          await audit(tx, u.employeeId, "YETKI_VER", `employee:${t.id}`, { atama: id, ...b, yetkiler });
        });
        return reply.code(201).send({ id });
      },
    );

    app.delete(
      "/manage/permissions/assignments/:id",
      {
        schema: { tags, summary: "Yetki atamasını geri al", security, params: PermissionAssignmentParams, response: { 200: Ok, ...errors } },
      },
      async (req) => {
        const u = req.authUser!;
        const a = await one<{ employee_id: string; template_id: string | null; yetki: Permission | null; birim_id: string | null }>(
          db,
          sql`SELECT employee_id, template_id, yetki, birim_id FROM permission_assignments WHERE id = ${req.params.id}::uuid`,
        );
        if (!a) throw new HttpError(404, "Atama bulunamadı");
        // Kaydı imha edilmiş kişinin ataması listelenmez; 500 yerine 404.
        const t = await loadEmployee(db, a.employee_id);
        if (!t) throw new HttpError(404, "Çalışan bulunamadı");
        const yetkiler = a.template_id ? (await templateById(a.template_id))?.yetkiler ?? [] : [a.yetki!];
        assertGrant(u, t, yetkiler, a.birim_id);
        await db.transaction(async (tx) => {
          await tx.execute(sql`DELETE FROM permission_assignments WHERE id = ${req.params.id}::uuid`);
          await audit(tx, u.employeeId, "YETKI_GERI_AL", `employee:${t.id}`, { atama: req.params.id, ...a, yetkiler });
        });
        return { tamam: true as const };
      },
    );

    app.put(
      "/manage/permissions/revokes",
      {
        schema: {
          tags,
          summary: "Bir yetkiyi kişiden kaldır ya da kaldırmayı geri al (şablondan ya da rolden gelse bile)",
          security,
          body: PermissionRevokeSet,
          response: { 200: Ok, ...errors },
        },
      },
      async (req) => {
        const u = req.authUser!;
        const b = req.body;
        const t = await loadEmployee(db, b.employee_id);
        if (!t?.aktif) throw new HttpError(404, "Aktif çalışan bulunamadı");
        // Şirket geneli yetkiler (İK, muhasebe, sistem yönetimi) birime bağlı değildir: kaldırma da şirket kapsamında denetlenir.
        assertGrant(u, t, [b.yetki], COMPANY_ONLY_PERMISSIONS.includes(b.yetki) ? null : t.birim_id);
        await db.transaction(async (tx) => {
          if (b.kaldirildi) {
            await tx.execute(sql`INSERT INTO permission_revokes (employee_id, yetki) VALUES (${t.id}, ${b.yetki}) ON CONFLICT DO NOTHING`);
          } else {
            await tx.execute(sql`DELETE FROM permission_revokes WHERE employee_id = ${t.id} AND yetki = ${b.yetki}`);
          }
          await audit(tx, u.employeeId, b.kaldirildi ? "YETKI_KALDIR" : "YETKI_KALDIRMA_GERI_AL", `employee:${t.id}`, b);
        });
        return { tamam: true as const };
      },
    );

    const requireTemplateAdmin = (u: AuthUser, yetkiler: readonly Permission[]) => {
      if (!covers(u.yetki, "YETKI_VER", null)) throw new HttpError(403, "Şablonları şirket genelinde YETKI_VER yetkisi olan yönetir");
      for (const y of yetkiler) if (!covers(u.yetki, y, null)) throw new HttpError(403, `${y} yetkisine şirket genelinde sahip değilsin`);
    };

    app.post(
      "/manage/permission-templates",
      { schema: { tags, summary: "Yetki şablonu oluştur", security, body: PermissionTemplateCreate, response: { 201: PermissionTemplate, ...errors } } },
      async (req, reply) => {
        const u = req.authUser!;
        const b = req.body;
        requireTemplateAdmin(u, b.yetkiler);
        const id = randomUUID();
        await db.transaction(async (tx) => {
          if (await one(tx, sql`SELECT 1 FROM permission_templates WHERE ad = ${b.ad}`)) throw new HttpError(409, "Bu adla bir şablon var");
          await tx.execute(sql`INSERT INTO permission_templates (id, ad, aciklama, yetkiler) VALUES (${id}, ${b.ad}, ${b.aciklama}, ${sql.param([...new Set(b.yetkiler)])}::text[])`);
          await audit(tx, u.employeeId, "YETKI_SABLONU_EKLE", `permission_template:${id}`, b);
        });
        return reply.code(201).send((await templateById(id))!);
      },
    );

    app.patch(
      "/manage/permission-templates/:id",
      {
        schema: {
          tags,
          summary: "Yetki şablonunu değiştir (şablonu taşıyan herkesi etkiler)",
          security,
          params: PermissionTemplateParams,
          body: PermissionTemplateUpdate,
          response: { 200: PermissionTemplate, ...errors },
        },
      },
      async (req) => {
        const u = req.authUser!;
        const s = await templateById(req.params.id);
        if (!s) throw new HttpError(404, "Şablon bulunamadı");
        const b = req.body;
        requireTemplateAdmin(u, [...s.yetkiler, ...(b.yetkiler ?? [])]);
        await db.transaction(async (tx) => {
          if (b.ad !== undefined && (await one(tx, sql`SELECT 1 FROM permission_templates WHERE ad = ${b.ad} AND id <> ${s.id}`))) {
            throw new HttpError(409, "Bu adla bir şablon var");
          }
          const set: ReturnType<typeof sql>[] = [];
          if (b.ad !== undefined) set.push(sql`ad = ${b.ad}`);
          if (b.aciklama !== undefined) set.push(sql`aciklama = ${b.aciklama}`);
          if (b.yetkiler !== undefined) set.push(sql`yetkiler = ${sql.param([...new Set(b.yetkiler)])}::text[]`);
          if (set.length) await tx.execute(sql`UPDATE permission_templates SET ${sql.join(set, sql`, `)} WHERE id = ${s.id}`);
          await audit(tx, u.employeeId, "YETKI_SABLONU_DUZENLE", `permission_template:${s.id}`, { yeni: b, onceki: s });
        });
        return (await templateById(s.id))!;
      },
    );

    app.delete(
      "/manage/permission-templates/:id",
      {
        schema: { tags, summary: "Yetki şablonunu sil (atamaları da kalkar)", security, params: PermissionTemplateParams, response: { 200: Ok, ...errors } },
      },
      async (req) => {
        const u = req.authUser!;
        const s = await templateById(req.params.id);
        if (!s) throw new HttpError(404, "Şablon bulunamadı");
        requireTemplateAdmin(u, s.yetkiler);
        await db.transaction(async (tx) => {
          await tx.execute(sql`DELETE FROM permission_templates WHERE id = ${s.id}`);
          await audit(tx, u.employeeId, "YETKI_SABLONU_SIL", `permission_template:${s.id}`, s);
        });
        return { tamam: true as const };
      },
    );
  };

async function unitList(db: Db, id?: string): Promise<ManagedUnit[]> {
  const rows = await queryRows<{
    id: string; crm_birim_id: string | null; ad: string; tur: ManagedUnit["tur"]; ust_birim_id: string | null;
    yonetici_id: string | null; yonetici_ad: string | null; bosta_esigi_sn: number | null; gunluk_mola_dk: number | null; kisi_sayisi: number;
  }>(
    db,
    sql`SELECT u.id, u.crm_birim_id, u.ad, u.tur, u.ust_birim_id, u.yonetici_id, y.ad_soyad AS yonetici_ad,
               u.bosta_esigi_sn::int, u.gunluk_mola_dk::int,
               (SELECT count(*) FROM unit_memberships m JOIN employees e ON e.id = m.employee_id
                WHERE m.unit_id = u.id AND m.bitis IS NULL AND e.aktif)::int AS kisi_sayisi
        FROM org_units u LEFT JOIN employees y ON y.id = u.yonetici_id
        ${id ? sql`WHERE u.id = ${id}::uuid` : sql``}
        ORDER BY u.ust_birim_id NULLS FIRST, u.ad`,
  );
  return rows.map((r) => ({
    id: r.id, crm_birim_id: r.crm_birim_id, ad: r.ad, tur: r.tur, ust_birim_id: r.ust_birim_id,
    yonetici: r.yonetici_id ? { id: r.yonetici_id, ad: r.yonetici_ad } : null,
    bosta_esigi_sn: r.bosta_esigi_sn, gunluk_mola_dk: r.gunluk_mola_dk, kisi_sayisi: r.kisi_sayisi,
  }));
}
