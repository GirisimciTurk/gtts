/**
 * SynergyHub iş katmanı: serbest uzmanın haftalık iş beyanı ve Açık Görev Pazarı (Bounty Board).
 * Kurallar: packages/api/src/work.ts, migrations/0050_is_beyani.sql.
 *
 * - "Kart yoksa ödeme yok": beyan yalnızca serbest uzmanın kendisine atanmış, iptal edilmemiş bir karta
 *   yazılır; kart ve hafta başına bir beyan. Bu hafta ve önceki dört haftaya yazılır.
 * - Taslak, gönderilen ve reddedilen beyan değişir (taslağa döner) ya da silinir; onaylanan değişmez.
 * - Hafta gönderilince beyanlar Pod Liderinin kuyruğuna düşer ve ona bildirim gider: Açık Görev kartında
 *   ilanı yayımlayan, diğer kartlarda kişinin yönetici zinciri (vekalet dahil). Kimse kendi beyanına karar
 *   vermez. Ret gerekçelidir ve serbest uzmana bildirilir.
 * - Teslim fikri mülkiyet devri onayı ister; onaylanan teslim kartı tamamlar, story point'i beyana kilitler,
 *   Açık Görev kartında Açık Görev Kupası verir.
 * - İlanı Pod Lideri (bir birimin yöneticisi ya da GOREV_ATA yetkisi olan) yayımlar; serbest uzman ve tam zamanlı
 *   üstlenir (tam zamanlı 12 Aralık 2026'dan beri; pazarlamacı üstlenmez). Serbest uzman teslimi haftalık beyanla,
 *   tam zamanlı "Teslim et"le bildirir (src/bounty-delivery.ts). Üstlenen, teslimini beyan etmeden vazgeçebilir;
 *   yayımlayan, teslim beyan edilmeden iptal eder.
 */
import { randomUUID } from "node:crypto";
import { sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import {
  BountiesQuery,
  BountiesResponse,
  Bounty,
  BountyCreate,
  BountyParams,
  DeclarationDecision,
  DeclarationParams,
  DeclarationsApprove,
  DeclarationsApproveResponse,
  DeclarationsQuery,
  DeclarationsResponse,
  DeclarationSubmit,
  DeclarationSubmitResponse,
  DeclarationUpsert,
  ErrorResponse,
  IP_DEVRI_METNI,
  IP_DEVRI_SURUM,
  MyDeclarationsQuery,
  MyDeclarationsResponse,
  WorkDeclaration,
  type SabitUcret,
} from "@gtts/api";
import { queryRows, withViewer, type Db } from "../db/client.js";
import { requireUser, type AuthUser, type UserAuthOptions } from "../auth/user-token.js";
import { HttpError } from "../http-error.js";
import { audit } from "../audit.js";
import { businessDayOf, localParts } from "../compute/tz.js";
import { loadPreferences } from "../preferences.js";
import { managedUnits } from "../reports/time-by.js";
import { managersOf } from "../jobs/notifications.js";
import { awardSystemKupa } from "./recognitions.js";
import { deliverBounty, withdrawDelivery } from "../bounty-delivery.js";

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
type Writer = Pick<Tx, "execute">;

const errors = { 400: ErrorResponse, 401: ErrorResponse, 403: ErrorResponse, 404: ErrorResponse, 409: ErrorResponse, 503: ErrorResponse };
const security = [{ crmKullanici: [] }];
const viewerOf = (u: AuthUser) => ({ employeeId: u.employeeId, ik: u.roller.has("IK") });

/** Beyan yazılabilen geçmiş: bu hafta ve önceki dört hafta. */
const GECMIS_HAFTA = 4;

const rowsOf = async <T>(w: Writer, q: SQL): Promise<T[]> => (await w.execute(q)).rows as T[];
const isUniqueViolation = (e: unknown) =>
  (e as { code?: string }).code === "23505" || (e as { cause?: { code?: string } }).cause?.code === "23505";

const kisi = (id: string, ad: string | null, sehir: string | null) => ({ employee_id: id, ad_soyad: ad, sehir });

// ───────────── Beyan ─────────────

interface DeclRow {
  id: string;
  employee_id: string;
  calisan_ad: string | null;
  calisan_sehir: string | null;
  task_id: string;
  gorev_baslik: string;
  gorev_sp: WorkDeclaration["story_point"];
  acik_gorev_id: string | null;
  gorev_ucret: number | null;
  gorev_ucret_pb: SabitUcret["para_birimi"] | null;
  hafta: string;
  dakika: number;
  teslim: boolean;
  not_metni: string;
  ip_devri_surum: string | null;
  ip_devri_zamani: Date | null;
  story_point: WorkDeclaration["story_point"];
  sabit_ucret: number | null;
  sabit_ucret_pb: SabitUcret["para_birimi"] | null;
  durum: WorkDeclaration["durum"];
  gonderme_zamani: Date | null;
  karar_veren_id: string | null;
  karar_veren_ad: string | null;
  karar_veren_sehir: string | null;
  karar_zamani: Date | null;
  red_gerekcesi: string | null;
  karar_verebilir: boolean;
}

/** Bekleyen beyana karar verebilir mi: Açık Görev kartında ilanı yayımlayan, diğerlerinde yönetici zinciri. */
const kararYetkisi = (me: string) => sql`(d.durum = 'BEKLIYOR' AND d.employee_id <> ${me}::uuid AND CASE
  WHEN b.id IS NOT NULL THEN b.yayimlayan_id = ${me}::uuid
  ELSE gtts_yonetir(${me}::uuid, d.employee_id, current_date) END)`;

const declSelect = (me: string, where: SQL) => sql`
  SELECT d.id, d.employee_id, e.ad_soyad AS calisan_ad, e.sehir AS calisan_sehir,
         d.task_id, t.baslik AS gorev_baslik, t.story_point AS gorev_sp, b.id AS acik_gorev_id,
         t.sabit_ucret::float8 AS gorev_ucret, t.sabit_ucret_para_birimi AS gorev_ucret_pb,
         d.hafta::text AS hafta, d.dakika, d.teslim, d.not_metni, d.ip_devri_surum, d.ip_devri_zamani, d.story_point,
         d.sabit_ucret::float8 AS sabit_ucret, d.sabit_ucret_para_birimi AS sabit_ucret_pb,
         d.durum, d.gonderme_zamani, d.karar_veren_id, k.ad_soyad AS karar_veren_ad, k.sehir AS karar_veren_sehir,
         d.karar_zamani, d.red_gerekcesi, ${kararYetkisi(me)} AS karar_verebilir
  FROM work_declarations d
  JOIN employees e ON e.id = d.employee_id
  JOIN tasks t ON t.id = d.task_id
  LEFT JOIN bounties b ON b.task_id = d.task_id
  LEFT JOIN employees k ON k.id = d.karar_veren_id
  WHERE ${where}`;

const ucret = (tutar: number | null, pb: SabitUcret["para_birimi"] | null): SabitUcret | null =>
  tutar !== null && pb ? { tutar, para_birimi: pb } : null;

function toDecl(r: DeclRow): WorkDeclaration {
  return {
    id: r.id,
    calisan: kisi(r.employee_id, r.calisan_ad, r.calisan_sehir),
    gorev: {
      id: r.task_id,
      baslik: r.gorev_baslik,
      story_point: r.gorev_sp,
      acik_gorev_id: r.acik_gorev_id,
      sabit_ucret: ucret(r.gorev_ucret, r.gorev_ucret_pb),
    },
    hafta: r.hafta,
    dakika: r.dakika,
    teslim: r.teslim,
    not_metni: r.not_metni,
    ip_devri_surum: r.ip_devri_surum,
    ip_devri_zamani: r.ip_devri_zamani?.toISOString() ?? null,
    story_point: r.story_point,
    sabit_ucret: ucret(r.sabit_ucret, r.sabit_ucret_pb),
    durum: r.durum,
    gonderme_zamani: r.gonderme_zamani?.toISOString() ?? null,
    karar_veren: r.karar_veren_id ? kisi(r.karar_veren_id, r.karar_veren_ad, r.karar_veren_sehir) : null,
    karar_zamani: r.karar_zamani?.toISOString() ?? null,
    red_gerekcesi: r.red_gerekcesi,
    karar_verebilir: r.karar_verebilir,
  };
}

// ───────────── Açık Görev Pazarı ─────────────

interface BountyRow {
  id: string;
  baslik: string;
  aciklama: string;
  story_point: Bounty["story_point"];
  odul: number;
  para_birimi: Bounty["para_birimi"];
  son_tarih: string | null;
  yayimlayan_id: string;
  yayimlayan_ad: string | null;
  yayimlayan_sehir: string | null;
  zaman: Date;
  alan_id: string | null;
  alan_ad: string | null;
  alan_sehir: string | null;
  alinma_zamani: Date | null;
  task_id: string | null;
  durum: Bounty["durum"];
}

const bountySelect = (where: SQL) => sql`
  SELECT b.id, b.baslik, b.aciklama, b.story_point, b.odul::float8 AS odul, b.para_birimi, b.son_tarih::text AS son_tarih,
         b.yayimlayan_id, y.ad_soyad AS yayimlayan_ad, y.sehir AS yayimlayan_sehir, b.zaman,
         b.alan_id, a.ad_soyad AS alan_ad, a.sehir AS alan_sehir, b.alinma_zamani, b.task_id,
         CASE WHEN b.iptal_zamani IS NOT NULL THEN 'IPTAL'
              WHEN b.task_id IS NULL THEN 'ACIK'
              WHEN EXISTS (SELECT 1 FROM work_declarations x WHERE x.task_id = b.task_id AND x.teslim AND x.durum = 'ONAYLANDI') THEN 'TAMAMLANDI'
              WHEN EXISTS (SELECT 1 FROM work_declarations x WHERE x.task_id = b.task_id AND x.teslim AND x.durum = 'BEKLIYOR') THEN 'TESLIM_BEKLIYOR'
              ELSE 'ALINDI' END AS durum
  FROM bounties b
  JOIN employees y ON y.id = b.yayimlayan_id
  LEFT JOIN employees a ON a.id = b.alan_id
  WHERE ${where}`;

function toBounty(r: BountyRow, me: string, ustlenir: boolean, bugun: string): Bounty {
  return {
    id: r.id,
    baslik: r.baslik,
    aciklama: r.aciklama,
    story_point: r.story_point,
    odul: r.odul,
    para_birimi: r.para_birimi,
    son_tarih: r.son_tarih,
    yayimlayan: kisi(r.yayimlayan_id, r.yayimlayan_ad, r.yayimlayan_sehir),
    zaman: r.zaman.toISOString(),
    alan: r.alan_id ? kisi(r.alan_id, r.alan_ad, r.alan_sehir) : null,
    alinma_zamani: r.alinma_zamani?.toISOString() ?? null,
    task_id: r.task_id,
    durum: r.durum,
    yayimladim: r.yayimlayan_id === me,
    benim: r.alan_id === me,
    ustlenebilir: ustlenir && r.durum === "ACIK" && r.yayimlayan_id !== me && (r.son_tarih === null || r.son_tarih >= bugun),
  };
}

export const workRoutes = (db: Db, auth: UserAuthOptions | null): FastifyPluginAsyncZod =>
  async (app) => {
    app.addHook("preHandler", requireUser(db, auth));

    async function serbestMi(id: string): Promise<boolean> {
      const [r] = await queryRows<{ s: boolean }>(db, sql`SELECT calisma_turu = 'SERBEST' AS s FROM employees WHERE id = ${id}`);
      return r?.s ?? false;
    }
    async function requireSerbest(user: AuthUser) {
      if (!(await serbestMi(user.employeeId))) throw new HttpError(403, "İş beyanı serbest uzmanlar içindir; tam zamanlı çalışmanın süresi ajandan gelir");
    }
    /** Pod Lideri: bir birimin yöneticisi (vekalet dahil) ya da GOREV_ATA yetkisi olan. */
    async function podLideri(user: AuthUser): Promise<boolean> {
      return user.yetki.yetkiler.has("GOREV_ATA") || (await managedUnits(db, user.employeeId)).length > 0;
    }
    async function weekOf(user: AuthUser): Promise<string> {
      const [r] = await queryRows<{ h: string }>(db, sql`SELECT date_trunc('week', now() AT TIME ZONE ${user.saatDilimi})::date::text AS h`);
      return r!.h;
    }
    const haftaEkle = (h: string, n: number) => {
      const d = new Date(`${h}T00:00:00Z`);
      d.setUTCDate(d.getUTCDate() + 7 * n);
      return d.toISOString().slice(0, 10);
    };
    async function adOf(id: string): Promise<string> {
      const [r] = await queryRows<{ ad: string }>(db, sql`SELECT coalesce(ad_soyad, crm_personel_id) AS ad FROM employees WHERE id = ${id}`);
      return r?.ad ?? "";
    }
    async function notify(
      w: Writer,
      alici: string,
      tur: "BEYAN" | "GOREV",
      anahtar: string,
      metin: (en: boolean) => { baslik: string; govde: string },
      baglanti: Record<string, unknown>,
    ) {
      const en = (await loadPreferences(db, [alici])).get(alici)?.dil === "en";
      const { baslik, govde } = metin(en);
      await w.execute(sql`
        INSERT INTO notifications (alici_id, tur, anahtar, baslik, govde, baglanti)
        VALUES (${alici}, ${tur}, ${anahtar.slice(0, 200)}, ${baslik.slice(0, 200)}, ${govde.slice(0, 1000)}, ${JSON.stringify(baglanti)}::jsonb)
        ON CONFLICT (alici_id, anahtar) DO NOTHING`);
    }
    const loadDecl = async (user: AuthUser, id: string) =>
      (await queryRows<DeclRow>(db, declSelect(user.employeeId, sql`d.id = ${id}`)))[0];

    // ───────────── Serbest uzmanın beyanı ─────────────
    app.get(
      "/me/declarations",
      {
        schema: {
          tags: ["is-beyani"],
          summary: "Serbest uzmanın bir haftalık iş beyanı ve beyan yazılabilecek kartları",
          description: "Hafta verilmezse bu hafta (kişinin saat diliminde). Yalnızca serbest uzman.",
          security,
          querystring: MyDeclarationsQuery,
          response: { 200: MyDeclarationsResponse, ...errors },
        },
      },
      async (req) => {
        const user = req.authUser!;
        const me = user.employeeId;
        await requireSerbest(user);
        const bu = await weekOf(user);
        const hafta = req.query.hafta ?? bu;
        const beyanlar = await withViewer(db, viewerOf(user), (v) =>
          queryRows<DeclRow>(v, sql`${declSelect(me, sql`d.employee_id = ${me} AND d.hafta = ${hafta}::date`)} ORDER BY t.baslik, d.id`),
        );
        const kartlar = await queryRows<{
          id: string;
          baslik: string;
          story_point: Bounty["story_point"] | null;
          acik_gorev_id: string | null;
          tutar: number | null;
          pb: SabitUcret["para_birimi"] | null;
        }>(
          db,
          sql`SELECT t.id, t.baslik, t.story_point, b.id AS acik_gorev_id, t.sabit_ucret::float8 AS tutar, t.sabit_ucret_para_birimi AS pb
              FROM tasks t LEFT JOIN bounties b ON b.task_id = t.id
              WHERE t.atanan_id = ${me} AND t.durum <> 'IPTAL'
                AND NOT EXISTS (SELECT 1 FROM work_declarations x WHERE x.task_id = t.id AND x.teslim AND x.durum = 'ONAYLANDI')
              ORDER BY t.durum = 'ACIK' DESC, t.olusturma_zamani DESC, t.id LIMIT 200`,
        );
        return {
          hafta,
          bu_hafta: bu,
          yazilabilir: hafta <= bu && hafta >= haftaEkle(bu, -GECMIS_HAFTA),
          beyanlar: beyanlar.map(toDecl),
          kartlar: kartlar.map(({ tutar, pb, ...k }) => ({ ...k, sabit_ucret: ucret(tutar, pb) })),
          ip_devri: { surum: IP_DEVRI_SURUM, metin: IP_DEVRI_METNI },
        };
      },
    );

    app.post(
      "/me/declarations",
      {
        schema: {
          tags: ["is-beyani"],
          summary: "Bir karta haftalık beyan yazar ya da değiştirir (taslak)",
          description:
            "Kart ve hafta başına bir beyan: yoksa açılır, varsa değişir. Gönderilen ya da reddedilen beyan değişince taslağa döner; " +
            "onaylanan değişmez. Teslim için `ip_devri_surum` güncel fikri mülkiyet devri metninin sürümü olmalıdır.",
          security,
          body: DeclarationUpsert,
          response: { 200: WorkDeclaration, 201: WorkDeclaration, ...errors },
        },
      },
      async (req, reply) => {
        const user = req.authUser!;
        const me = user.employeeId;
        const b = req.body;
        await requireSerbest(user);
        const bu = await weekOf(user);
        if (b.hafta > bu || b.hafta < haftaEkle(bu, -GECMIS_HAFTA)) {
          throw new HttpError(400, "Beyan bu haftaya ya da önceki dört haftaya yazılır");
        }
        const [t] = await queryRows<{ atanan_id: string; durum: string; teslimli: boolean; mevcut: boolean }>(
          db,
          sql`SELECT t.atanan_id, t.durum,
                     EXISTS (SELECT 1 FROM work_declarations x WHERE x.task_id = t.id AND x.teslim AND x.durum = 'ONAYLANDI') AS teslimli,
                     EXISTS (SELECT 1 FROM work_declarations x WHERE x.task_id = t.id AND x.employee_id = ${me} AND x.hafta = ${b.hafta}::date AND x.durum <> 'ONAYLANDI') AS mevcut
              FROM tasks t WHERE t.id = ${b.task_id}`,
        );
        if (!t || t.atanan_id !== me) throw new HttpError(403, "Beyan yalnızca sana atanmış bir karta yazılır");
        if (t.durum === "IPTAL") throw new HttpError(409, "İptal edilen karta beyan yazılmaz");
        // Teslimi onaylanan karta yeni beyan yazılmaz; o haftaların reddedilen ya da taslak saat beyanı düzeltilebilir.
        if (t.teslimli && (b.teslim || !t.mevcut)) throw new HttpError(409, "Bu kartın teslimi onaylandı; yeni beyan yazılmaz");
        if (b.teslim && b.ip_devri_surum !== IP_DEVRI_SURUM) throw new HttpError(400, "Teslim için fikri mülkiyet devrini onaylamalısın");

        const ip = b.teslim ? sql`${IP_DEVRI_SURUM}, now()` : sql`NULL, NULL`;
        const [r] = await queryRows<{ id: string; yeni: boolean }>(
          db,
          sql`INSERT INTO work_declarations AS d (id, employee_id, task_id, hafta, dakika, teslim, not_metni, ip_devri_surum, ip_devri_zamani)
              VALUES (${randomUUID()}, ${me}, ${b.task_id}, ${b.hafta}::date, ${b.dakika}, ${b.teslim}, ${b.not_metni}, ${ip})
              ON CONFLICT (employee_id, task_id, hafta) DO UPDATE SET
                dakika = EXCLUDED.dakika, teslim = EXCLUDED.teslim, not_metni = EXCLUDED.not_metni,
                ip_devri_surum = EXCLUDED.ip_devri_surum, ip_devri_zamani = EXCLUDED.ip_devri_zamani,
                durum = 'TASLAK', gonderme_zamani = NULL, karar_veren_id = NULL, karar_zamani = NULL, red_gerekcesi = NULL,
                guncelleme = now()
              WHERE d.durum <> 'ONAYLANDI'
              RETURNING d.id, (xmax = 0) AS yeni`,
        );
        if (!r) throw new HttpError(409, "Bu kartın bu haftaki beyanı onaylandı; değişmez");
        return reply.code(r.yeni ? 201 : 200).send(toDecl((await loadDecl(user, r.id))!));
      },
    );

    app.delete(
      "/me/declarations/:id",
      {
        schema: {
          tags: ["is-beyani"],
          summary: "Taslak, bekleyen ya da reddedilen beyanını siler",
          description: "Onaylanan beyan silinmez.",
          security,
          params: DeclarationParams,
          response: { 204: z.null(), ...errors },
        },
      },
      async (req, reply) => {
        const me = req.authUser!.employeeId;
        const [d] = await queryRows<{ durum: string }>(db, sql`SELECT durum FROM work_declarations WHERE id = ${req.params.id} AND employee_id = ${me}`);
        if (!d) throw new HttpError(404, "Beyan bulunamadı");
        if (d.durum === "ONAYLANDI") throw new HttpError(409, "Onaylanan beyan silinmez");
        await db.execute(sql`DELETE FROM work_declarations WHERE id = ${req.params.id} AND employee_id = ${me} AND durum <> 'ONAYLANDI'`);
        return reply.code(204).send(null);
      },
    );

    app.post(
      "/me/declarations/submit",
      {
        schema: {
          tags: ["is-beyani"],
          summary: "Haftanın taslak beyanlarını Pod Liderinin onayına gönderir",
          description:
            "Açık Görev kartının beyanı ilanı yayımlayana, diğerleri kişinin yönetici zincirine düşer; karar verecek kişilere bildirim gider.",
          security,
          body: DeclarationSubmit,
          response: { 200: DeclarationSubmitResponse, ...errors },
        },
      },
      async (req) => {
        const user = req.authUser!;
        const me = user.employeeId;
        await requireSerbest(user);
        const hafta = req.body.hafta;
        if (hafta > (await weekOf(user))) throw new HttpError(400, "Gelecek hafta gönderilmez");
        const now = new Date();
        const ad = await adOf(me);
        const gonderilen = await db
          .transaction(async (tx) => {
            // Açık Görev kartlarının ilanları tutulur: gönderim sürerken ilan bırakılamaz ya da iptal edilemez (bekleyen
            // beyan askıda kalırdı); bırakma/iptal önce bittiyse kart iptal olmuştur ve beyan gönderilmez.
            await tx.execute(sql`
              SELECT 1 FROM bounties b JOIN work_declarations d ON d.task_id = b.task_id
              WHERE d.employee_id = ${me} AND d.hafta = ${hafta}::date AND d.durum = 'TASLAK' FOR SHARE OF b`);
            // Kartlar da tutulur: gönderilen beyanın kartının sabit ücreti bu sırada değişmesin (src/routes/tasks.ts).
            await tx.execute(sql`
              SELECT 1 FROM tasks t JOIN work_declarations d ON d.task_id = t.id
              WHERE d.employee_id = ${me} AND d.hafta = ${hafta}::date AND d.durum = 'TASLAK' FOR SHARE OF t`);
            const rows = await rowsOf<{ dakika: number; yayimlayan_id: string | null }>(
              tx,
              sql`UPDATE work_declarations d SET durum = 'BEKLIYOR', gonderme_zamani = ${now.toISOString()}, guncelleme = now()
                  FROM tasks t LEFT JOIN bounties b ON b.task_id = t.id
                  WHERE t.id = d.task_id AND d.employee_id = ${me} AND d.hafta = ${hafta}::date AND d.durum = 'TASLAK' AND t.durum <> 'IPTAL'
                  RETURNING d.dakika, b.yayimlayan_id`,
            );
            if (rows.length === 0) throw new HttpError(409, "Gönderilecek taslak beyan yok");
            const alicilar = new Map<string, { adet: number; dakika: number }>();
            const ekle = (id: string, dk: number) => {
              const a = alicilar.get(id) ?? { adet: 0, dakika: 0 };
              alicilar.set(id, { adet: a.adet + 1, dakika: a.dakika + dk });
            };
            const podlu = rows.some((r) => !r.yayimlayan_id);
            const yoneticiler = podlu ? await managersOf(tx, me, businessDayOf(now, user.saatDilimi), now) : [];
            if (podlu && yoneticiler.length === 0) {
              throw new HttpError(409, "Beyanını onaylayacak Pod Liderin yok; İK'dan seni bir pod'a (birime) bağlamasını iste");
            }
            for (const r of rows) for (const id of r.yayimlayan_id ? [r.yayimlayan_id] : yoneticiler) if (id !== me) ekle(id, r.dakika);
            for (const [alici, { adet, dakika }] of alicilar) {
              const saat = (en: boolean) => (Math.round((dakika / 60) * 10) / 10).toLocaleString(en ? "en-US" : "tr-TR");
              await notify(
                tx,
                alici,
                "BEYAN",
                `beyan:${me}:${hafta}:${now.toISOString()}`,
                (en) =>
                  en
                    ? { baslik: `Work declaration: ${ad}, week of ${hafta}`, govde: `${adet} card(s), ${saat(true)} h in total; awaiting your approval` }
                    : { baslik: `İş beyanı: ${ad}, ${hafta} haftası`, govde: `${adet} kart, toplam ${saat(false)} saat; onayını bekliyor` },
                { ekran: "onaylar" },
              );
            }
            return rows.length;
          })
          .catch((e: unknown) => {
            if (isUniqueViolation(e)) throw new HttpError(409, "Bu kartın teslimi zaten onay bekliyor ya da onaylandı");
            throw e;
          });
        return { gonderilen };
      },
    );

    // ───────────── Pod Liderinin kuyruğu ─────────────
    app.get(
      "/declarations",
      {
        schema: {
          tags: ["is-beyani"],
          summary: "İş beyanı kuyruğu: karar vermen beklenenler ya da verdiğin kararlar",
          security,
          querystring: DeclarationsQuery,
          response: { 200: DeclarationsResponse, ...errors },
        },
      },
      async (req) => {
        const user = req.authUser!;
        const me = user.employeeId;
        const q = req.query;
        const rows = await withViewer(db, viewerOf(user), (v) =>
          queryRows<DeclRow>(
            v,
            q.durum === "BEKLIYOR"
              ? sql`${declSelect(me, kararYetkisi(me))} ORDER BY e.ad_soyad, d.employee_id, d.hafta, t.baslik LIMIT ${q.limit}`
              : sql`${declSelect(me, sql`d.karar_veren_id = ${me}`)} ORDER BY d.karar_zamani DESC, d.id LIMIT ${q.limit}`,
          ),
        );
        return { beyanlar: rows.map(toDecl) };
      },
    );

    /** Bir beyana karar verir (işlem içinde). */
    async function decide(tx: Tx, user: AuthUser, id: string, karar: "ONAYLA" | "REDDET", gerekce: string | undefined) {
      const me = user.employeeId;
      const [d] = await rowsOf<{
        employee_id: string;
        task_id: string;
        hafta: string;
        dakika: number;
        teslim: boolean;
        durum: string;
        baslik: string;
        gorev_sp: number | null;
        ucret: string | null;
        ucret_pb: string | null;
        bounty_id: string | null;
        yayimlayan_id: string | null;
        yonetir: boolean;
      }>(
        tx,
        sql`SELECT d.employee_id, d.task_id, d.hafta::text AS hafta, d.dakika, d.teslim, d.durum, t.baslik, t.story_point AS gorev_sp,
                   t.sabit_ucret::text AS ucret, t.sabit_ucret_para_birimi AS ucret_pb,
                   b.id AS bounty_id, b.yayimlayan_id, gtts_yonetir(${me}::uuid, d.employee_id, current_date) AS yonetir
            FROM work_declarations d JOIN tasks t ON t.id = d.task_id LEFT JOIN bounties b ON b.task_id = d.task_id
            WHERE d.id = ${id} FOR UPDATE OF d, t`,
      );
      if (!d) throw new HttpError(404, "Beyan bulunamadı");
      if (d.employee_id === me) throw new HttpError(403, "Kendi beyanına karar veremezsin");
      if (!(d.bounty_id ? d.yayimlayan_id === me : d.yonetir)) {
        const gorunur = await withViewer(db, viewerOf(user), (v) => queryRows(v, sql`SELECT 1 FROM work_declarations WHERE id = ${id}`));
        throw gorunur.length
          ? new HttpError(403, "Bu beyana Pod Lideri karar verir: Açık Görev kartında ilanı yayımlayan, diğerlerinde yönetici zinciri")
          : new HttpError(404, "Beyan bulunamadı");
      }
      if (d.durum !== "BEKLIYOR") throw new HttpError(409, "Beyan onay beklemiyor");
      if (karar === "ONAYLA") {
        await tx.execute(sql`
          UPDATE work_declarations SET durum = 'ONAYLANDI', karar_veren_id = ${me}, karar_zamani = now(), guncelleme = now(),
                 story_point = ${d.teslim ? d.gorev_sp : null},
                 sabit_ucret = ${d.teslim ? d.ucret : null}::numeric, sabit_ucret_para_birimi = ${d.teslim ? d.ucret_pb : null}
          WHERE id = ${id}`);
        if (d.teslim) {
          await tx.execute(sql`UPDATE tasks SET durum = 'TAMAMLANDI' WHERE id = ${d.task_id} AND durum = 'ACIK'`);
          if (d.bounty_id) {
            await awardSystemKupa(tx, {
              alan_id: d.employee_id,
              kupa: "ACIK_GOREV",
              mesaj: `Açık görevi teslim etti: ${d.baslik}`.slice(0, 500),
              kaynak: `bounty:${d.bounty_id}`,
            });
          }
        }
        await audit(tx, me, "BEYAN_ONAY", `work_declaration:${id}`, {
          employee_id: d.employee_id,
          hafta: d.hafta,
          dakika: d.dakika,
          teslim: d.teslim,
          story_point: d.teslim ? d.gorev_sp : null,
          ...(d.teslim && d.ucret ? { sabit_ucret: { tutar: Number(d.ucret), para_birimi: d.ucret_pb } } : {}),
        });
        return;
      }
      await tx.execute(sql`
        UPDATE work_declarations SET durum = 'REDDEDILDI', karar_veren_id = ${me}, karar_zamani = now(), red_gerekcesi = ${gerekce!}, guncelleme = now()
        WHERE id = ${id}`);
      // Tam zamanlının reddedilen Açık Görev teslimi: Günlük işlerim'deki işaret kalkar, iş yeniden teslim edilebilir.
      const tamZamanli = d.bounty_id && !(await serbestMi(d.employee_id));
      if (tamZamanli && d.teslim) {
        await tx.execute(sql`
          UPDATE daily_plan_items i SET durum = NULL FROM daily_plans p
          WHERE p.id = i.plan_id AND NOT p.onaylandi AND i.task_id = ${d.task_id} AND i.durum = 'TAMAMLANDI'`);
      }
      await audit(tx, me, "BEYAN_RED", `work_declaration:${id}`, { employee_id: d.employee_id, hafta: d.hafta, gerekce });
      const ad = await adOf(me);
      await notify(
        tx,
        d.employee_id,
        "BEYAN",
        `beyan-red:${id}:${Date.now()}`,
        (en) =>
          en
            ? { baslik: `Declaration rejected: ${d.baslik}`, govde: `${ad}: ${gerekce}` }
            : { baslik: `Beyan reddedildi: ${d.baslik}`, govde: `${ad}: ${gerekce}` },
        tamZamanli ? { ekran: "pazar" } : { ekran: "beyan", hafta: d.hafta },
      );
    }

    app.post(
      "/declarations/:id/decision",
      {
        schema: {
          tags: ["is-beyani"],
          summary: "Bekleyen bir beyanı onaylar ya da gerekçeyle reddeder",
          description:
            "Onaylanan teslim kartı tamamlar ve kartın story point'ini beyana kilitler; Açık Görev kartında Açık Görev Kupası verilir. " +
            "Ret serbest uzmana bildirilir.",
          security,
          params: DeclarationParams,
          body: DeclarationDecision,
          response: { 200: WorkDeclaration, ...errors },
        },
      },
      async (req) => {
        const user = req.authUser!;
        await db.transaction((tx) => decide(tx, user, req.params.id, req.body.karar, req.body.gerekce));
        return toDecl((await loadDecl(user, req.params.id))!);
      },
    );

    app.post(
      "/declarations/approve",
      {
        schema: {
          tags: ["is-beyani"],
          summary: "Birden çok bekleyen beyanı birlikte onaylar (ör. bir kişinin haftası)",
          description: "Hepsi onaylanır ya da hiçbiri: biri onay beklemiyorsa ya da karar yetkin yoksa hiçbir şey değişmez.",
          security,
          body: DeclarationsApprove,
          response: { 200: DeclarationsApproveResponse, ...errors },
        },
      },
      async (req) => {
        const user = req.authUser!;
        const ids = [...new Set(req.body.ids)];
        await db.transaction(async (tx) => {
          for (const id of ids) await decide(tx, user, id, "ONAYLA", undefined);
        });
        return { onaylanan: ids.length };
      },
    );

    // ───────────── Açık Görev Pazarı ─────────────
    /** İlan üstlenebilen: serbest uzman ve tam zamanlı (dış pazarlamacı değil). */
    async function ustlenirMi(id: string): Promise<boolean> {
      const [r] = await queryRows<{ u: boolean }>(db, sql`SELECT calisma_turu IN ('SERBEST', 'TAM_ZAMANLI') AS u FROM employees WHERE id = ${id}`);
      return r?.u ?? false;
    }
    async function bountyContext(user: AuthUser) {
      const [ustlenir, gun] = [await ustlenirMi(user.employeeId), businessDayOf(new Date(), user.saatDilimi)];
      return { ustlenir, gun };
    }
    async function loadBounty(user: AuthUser, id: string): Promise<Bounty | undefined> {
      const [r] = await queryRows<BountyRow>(db, bountySelect(sql`b.id = ${id}`));
      if (!r) return undefined;
      const c = await bountyContext(user);
      return toBounty(r, user.employeeId, c.ustlenir, c.gun);
    }

    app.get(
      "/bounties",
      {
        schema: {
          tags: ["acik-gorev"],
          summary: "Açık Görev Pazarı: ilanlar",
          description: "İlanlar şirket içinde herkese açıktır. Serbest uzman ve tam zamanlı üstlenir; Pod Lideri yayımlar.",
          security,
          querystring: BountiesQuery,
          response: { 200: BountiesResponse, ...errors },
        },
      },
      async (req) => {
        const user = req.authUser!;
        const me = user.employeeId;
        const q = req.query;
        const filtre = {
          ACIK: sql`b.task_id IS NULL AND b.iptal_zamani IS NULL ORDER BY b.zaman DESC, b.id`,
          BENIM: sql`b.alan_id = ${me} ORDER BY b.alinma_zamani DESC, b.id`,
          YAYIMLADIGIM: sql`b.yayimlayan_id = ${me} ORDER BY b.zaman DESC, b.id`,
          HEPSI: sql`true ORDER BY b.zaman DESC, b.id`,
        }[q.liste];
        const rows = await queryRows<BountyRow>(db, sql`${bountySelect(filtre)} LIMIT ${q.limit}`);
        const c = await bountyContext(user);
        return { ilanlar: rows.map((r) => toBounty(r, me, c.ustlenir, c.gun)), yayimlayabilir: await podLideri(user) };
      },
    );

    app.post(
      "/bounties",
      {
        schema: {
          tags: ["acik-gorev"],
          summary: "Açık görev ilanı yayımlar (Pod Lideri)",
          description: "Aynı kimlikle tekrar gönderim yeni ilan açmaz (200). Denetim kaydına `ACIK_GOREV_YAYINLA` yazılır.",
          security,
          body: BountyCreate,
          response: { 200: Bounty, 201: Bounty, ...errors },
        },
      },
      async (req, reply) => {
        const user = req.authUser!;
        const me = user.employeeId;
        const b = req.body;
        if (!(await podLideri(user))) throw new HttpError(403, "Açık görevi yalnızca Pod Liderleri yayımlar");
        if (b.son_tarih && b.son_tarih < businessDayOf(new Date(), user.saatDilimi)) throw new HttpError(400, "Son tarih geçmiş bir gün olamaz");
        const created = await db.transaction(async (tx) => {
          const r = await tx.execute(sql`
            INSERT INTO bounties (id, baslik, aciklama, story_point, odul, para_birimi, son_tarih, yayimlayan_id)
            VALUES (${b.id}, ${b.baslik}, ${b.aciklama}, ${b.story_point}, ${b.odul}, ${b.para_birimi}, ${b.son_tarih ?? null}, ${me})
            ON CONFLICT (id) DO NOTHING`);
          if (!r.rowCount) return false;
          await audit(tx, me, "ACIK_GOREV_YAYINLA", `bounty:${b.id}`, {
            baslik: b.baslik,
            story_point: b.story_point,
            odul: b.odul,
            para_birimi: b.para_birimi,
            son_tarih: b.son_tarih ?? null,
          });
          return true;
        });
        const ilan = await loadBounty(user, b.id);
        if (!ilan || !ilan.yayimladim) throw new HttpError(409, "Bu ilan kimliği başka bir kayıtta kullanılmış");
        return reply.code(created ? 201 : 200).send(ilan);
      },
    );

    /** İlanı kilitleyip okur (işlem içinde). */
    async function lockBounty(tx: Tx, id: string) {
      // Önce kilit, sonra ayrı sorgu: kilidi beklerken işlenen beyanlar (gönderme ilanı FOR SHARE ile tutar) yeni anlık
      // görüntüde görünür; tek sorguda EXISTS'ler eski anlık görüntüyle değerlendirilirdi.
      await tx.execute(sql`SELECT 1 FROM bounties WHERE id = ${id} FOR UPDATE`);
      const [b] = await rowsOf<{
        baslik: string;
        story_point: number;
        son_tarih: string | null;
        yayimlayan_id: string;
        alan_id: string | null;
        task_id: string | null;
        iptal: boolean;
        teslim_beyani: boolean;
        bekleyen: boolean;
      }>(
        tx,
        sql`SELECT b.baslik, b.story_point, b.son_tarih::text AS son_tarih, b.yayimlayan_id, b.alan_id, b.task_id,
                   b.iptal_zamani IS NOT NULL AS iptal,
                   EXISTS (SELECT 1 FROM work_declarations x WHERE x.task_id = b.task_id AND x.teslim AND x.durum IN ('BEKLIYOR', 'ONAYLANDI')) AS teslim_beyani,
                   EXISTS (SELECT 1 FROM work_declarations x WHERE x.task_id = b.task_id AND x.durum = 'BEKLIYOR') AS bekleyen
            FROM bounties b WHERE b.id = ${id}`,
      );
      if (!b) throw new HttpError(404, "İlan bulunamadı");
      return b;
    }
    const BEKLEYEN_BEYAN = "Bu işin onay bekleyen saat beyanı var: önce yayımlayan karar vermeli ya da üstlenen beyanı geri çekmeli";
    /** Kartı iptal eder; karttaki taslak ve reddedilen beyanlar silinir (onaylananlar kalır; bekleyen varken çağrılmaz). */
    async function cancelCard(tx: Tx, taskId: string) {
      await tx.execute(sql`DELETE FROM work_declarations WHERE task_id = ${taskId} AND durum IN ('TASLAK', 'REDDEDILDI')`);
      await tx.execute(sql`UPDATE tasks SET durum = 'IPTAL' WHERE id = ${taskId}`);
    }

    app.post(
      "/bounties/:id/claim",
      {
        schema: {
          tags: ["acik-gorev"],
          summary: "Açık görevi üstlenir (serbest uzman ya da tam zamanlı)",
          description:
            "Üstlenene görev kartı açılır (açan: ilanı yayımlayan; puan ilandan). Yayımlayana bildirim gider. Serbest uzman " +
            "teslimi iş beyanıyla, tam zamanlı POST /bounties/{id}/deliver ile (ya da Günlük işlerim'de kartı işaretleyerek) bildirir.",
          security,
          params: BountyParams,
          response: { 200: Bounty, ...errors },
        },
      },
      async (req) => {
        const user = req.authUser!;
        const me = user.employeeId;
        if (!(await ustlenirMi(me))) throw new HttpError(403, "Açık görevi şirket çalışanları ve serbest uzmanlar üstlenir");
        // Son tarih takvim günüdür: 05:00'te başlayan iş günü gece yarısından sonra bir önceki günü sayardı.
        const y = localParts(new Date(), user.saatDilimi);
        const bugun = `${y.year}-${String(y.month).padStart(2, "0")}-${String(y.day).padStart(2, "0")}`;
        const ad = await adOf(me);
        await db.transaction(async (tx) => {
          const b = await lockBounty(tx, req.params.id);
          if (b.iptal) throw new HttpError(409, "İlan iptal edildi");
          // Yayımlayan teslime karar verir; kendi ilanını üstlenen kendi beyanına karar veremezdi.
          if (b.yayimlayan_id === me) throw new HttpError(409, "Kendi yayımladığın işi üstlenemezsin");
          if (b.task_id) throw new HttpError(409, b.alan_id === me ? "Bu işi zaten üstlendin" : "Bu işi başka biri üstlendi");
          if (b.son_tarih && b.son_tarih < bugun) throw new HttpError(409, "İlanın son tarihi geçti");
          const taskId = randomUUID();
          await tx.execute(sql`
            INSERT INTO tasks (id, atanan_id, olusturan_id, baslik, story_point)
            VALUES (${taskId}, ${me}, ${b.yayimlayan_id}, ${b.baslik}, ${b.story_point})`);
          await tx.execute(sql`UPDATE bounties SET alan_id = ${me}, alinma_zamani = now(), task_id = ${taskId} WHERE id = ${req.params.id}`);
          await notify(
            tx,
            b.yayimlayan_id,
            "GOREV",
            `acik-gorev:${req.params.id}:${taskId}`,
            (en) =>
              en ? { baslik: `Open task claimed: ${b.baslik}`, govde: `${ad} claimed this task` } : { baslik: `Açık görev üstlenildi: ${b.baslik}`, govde: `${ad} bu işi üstlendi` },
            { ekran: "pazar" },
          );
        });
        return (await loadBounty(user, req.params.id))!;
      },
    );

    /** İlanın kartını okur: isteyen üstlenmiş olmalı (değilse 403). */
    async function ustlendigimKart(user: AuthUser, id: string): Promise<string> {
      const [b] = await queryRows<{ alan_id: string | null; task_id: string | null; iptal: boolean }>(
        db,
        sql`SELECT alan_id, task_id, iptal_zamani IS NOT NULL AS iptal FROM bounties WHERE id = ${id}`,
      );
      if (!b) throw new HttpError(404, "İlan bulunamadı");
      if (b.alan_id !== user.employeeId || b.iptal || !b.task_id) throw new HttpError(403, "Yalnızca işi üstlenen teslim eder");
      return b.task_id;
    }
    const calisanOf = async (user: AuthUser) => {
      const [e] = await queryRows<{ id: string; saatDilimi: string }>(db, sql`SELECT id, saat_dilimi AS "saatDilimi" FROM employees WHERE id = ${user.employeeId}`);
      return e!;
    };

    app.post(
      "/bounties/:id/deliver",
      {
        schema: {
          tags: ["acik-gorev"],
          summary: "Üstlendiği açık görevi teslim eder (tam zamanlı)",
          description:
            "Kartın süresiz teslim beyanı ilanı yayımlayanın onayına düşer, ona bildirim gider; onay kartı tamamlar. Teslim zaten " +
            "onay bekliyorsa bir şey değişmez. Fikri mülkiyet iş sözleşmesiyle şirkettedir (ayrı devir onayı istenmez). Serbest " +
            "uzman teslimi iş beyanıyla bildirir (409). Günlük işlerim'de kartı yapıldı işaretlemek de aynı işi yapar.",
          security,
          params: BountyParams,
          response: { 200: Bounty, ...errors },
        },
      },
      async (req) => {
        const user = req.authUser!;
        const taskId = await ustlendigimKart(user, req.params.id);
        const emp = await calisanOf(user);
        await db.transaction((tx) => deliverBounty(tx, emp, taskId, { kati: true, now: new Date() }));
        return (await loadBounty(user, req.params.id))!;
      },
    );

    app.post(
      "/bounties/:id/withdraw",
      {
        schema: {
          tags: ["acik-gorev"],
          summary: "Onay bekleyen teslimini geri çeker (tam zamanlı)",
          description: "Kart yeniden üstlenilmiş duruma döner. Onaylanan teslim geri alınmaz (409).",
          security,
          params: BountyParams,
          response: { 200: Bounty, ...errors },
        },
      },
      async (req) => {
        const user = req.authUser!;
        const taskId = await ustlendigimKart(user, req.params.id);
        const emp = await calisanOf(user);
        await db.transaction(async (tx) => {
          await withdrawDelivery(tx, emp, taskId);
          // Günlük işlerim'deki işaret de kalkar: teslim geri çekilen iş yapılmamış görünür.
          await tx.execute(sql`
            UPDATE daily_plan_items i SET durum = NULL FROM daily_plans p
            WHERE p.id = i.plan_id AND NOT p.onaylandi AND i.task_id = ${taskId} AND i.durum = 'TAMAMLANDI'`);
        });
        return (await loadBounty(user, req.params.id))!;
      },
    );

    app.post(
      "/bounties/:id/release",
      {
        schema: {
          tags: ["acik-gorev"],
          summary: "Üstlendiği açık görevden vazgeçer",
          description: "Teslim beyan edilmediyse: kart iptal edilir, ilan yeniden açılır, yayımlayana bildirim gider.",
          security,
          params: BountyParams,
          response: { 200: Bounty, ...errors },
        },
      },
      async (req) => {
        const user = req.authUser!;
        const me = user.employeeId;
        const ad = await adOf(me);
        await db.transaction(async (tx) => {
          const b = await lockBounty(tx, req.params.id);
          if (b.alan_id !== me || b.iptal) throw new HttpError(403, "Yalnızca işi üstlenen vazgeçebilir");
          if (b.teslim_beyani) throw new HttpError(409, "Teslimi beyan edilen işten vazgeçilmez");
          // Bırakılan ilanın kartı ilandan kopar: bekleyen beyana karar verecek kimse kalmaz.
          if (b.bekleyen) throw new HttpError(409, BEKLEYEN_BEYAN);
          await cancelCard(tx, b.task_id!);
          await tx.execute(sql`UPDATE bounties SET alan_id = NULL, alinma_zamani = NULL, task_id = NULL WHERE id = ${req.params.id}`);
          await notify(
            tx,
            b.yayimlayan_id,
            "GOREV",
            `acik-gorev-birakildi:${req.params.id}:${b.task_id}`,
            (en) =>
              en
                ? { baslik: `Open task reopened: ${b.baslik}`, govde: `${ad} released this task; it is open again` }
                : { baslik: `Açık görev yeniden açıldı: ${b.baslik}`, govde: `${ad} bu işten vazgeçti; ilan yeniden açık` },
            { ekran: "pazar" },
          );
        });
        return (await loadBounty(user, req.params.id))!;
      },
    );

    app.post(
      "/bounties/:id/cancel",
      {
        schema: {
          tags: ["acik-gorev"],
          summary: "İlanı iptal eder (yayımlayan)",
          description:
            "Teslim beyan edilmediyse: üstlenilmişse kart iptal edilir ve üstlenene bildirim gider. Denetim kaydına `ACIK_GOREV_IPTAL` yazılır.",
          security,
          params: BountyParams,
          response: { 200: Bounty, ...errors },
        },
      },
      async (req) => {
        const user = req.authUser!;
        const me = user.employeeId;
        await db.transaction(async (tx) => {
          const b = await lockBounty(tx, req.params.id);
          if (b.yayimlayan_id !== me) throw new HttpError(403, "İlanı yalnızca yayımlayan iptal eder");
          if (b.iptal) throw new HttpError(409, "İlan zaten iptal edildi");
          if (b.teslim_beyani) throw new HttpError(409, "Teslimi beyan edilen ilan iptal edilmez; önce beyana karar ver");
          if (b.bekleyen) throw new HttpError(409, BEKLEYEN_BEYAN);
          await tx.execute(sql`UPDATE bounties SET iptal_zamani = now() WHERE id = ${req.params.id}`);
          if (b.task_id) {
            await cancelCard(tx, b.task_id);
            if (b.alan_id) {
              await notify(
                tx,
                b.alan_id,
                "GOREV",
                `acik-gorev-iptal:${req.params.id}`,
                (en) =>
                  en ? { baslik: `Open task cancelled: ${b.baslik}`, govde: "The publisher cancelled this task" } : { baslik: `Açık görev iptal edildi: ${b.baslik}`, govde: "İlanı yayımlayan bu işi iptal etti" },
                { ekran: "pazar" },
              );
            }
          }
          await audit(tx, me, "ACIK_GOREV_IPTAL", `bounty:${req.params.id}`, { baslik: b.baslik, ustlenilmisti: Boolean(b.task_id) });
        });
        return (await loadBounty(user, req.params.id))!;
      },
    );
  };
