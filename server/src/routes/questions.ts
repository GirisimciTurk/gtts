/**
 * Soru Sor (SynergyHub 3. aşama; migrations/0049_soru_sor.sql). Herkes adıyla ya da anonim soru sorar,
 * yanıtlar adıyladır. Soran en aydınlatıcı yanıtı seçer; yanıtlayana Bilgelik Kupası gider. Haftanın
 * Merak Sorusunu İK yayımlar; o hafta yanıtlayan herkese Merak Puanı verilir.
 *
 * Anonim soru gerçekten anonimdir: soranın kimliği veritabanına, denetim kaydına ve hata kaydına yazılmaz.
 * Bu eklentinin bütün rotalarında istek günlüğü kapalıdır (IP ve adres yazılmaz): yalnızca anonim rotalarda
 * kapalı olsaydı, soranın yanıt seçtikten hemen sonra soruyu yeniden açması günlükte IP'siyle görünür ve
 * kupanın zamanıyla eşleşirdi. Sorana bir kez rastgele bir anahtar verilir, yalnızca SHA-256 özeti saklanır;
 * soruyu sahiplenmenin tek yolu odur. Yanıt seçerken kendi yanıtını seçemesin diye o anki kimlikle
 * karşılaştırılır, saklanmaz.
 */
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { sql } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import {
  Answer,
  AnswerAccept,
  AnswerCreate,
  AnswerCreated,
  ErrorResponse,
  KUPA_PUANI,
  MerakCreate,
  MerakCurrent,
  Question,
  QuestionCreate,
  QuestionCreated,
  QuestionDetail,
  QuestionHide,
  QuestionParams,
  QuestionsMine,
  QuestionsMineResponse,
  QuestionsQuery,
  QuestionsResponse,
} from "@gtts/api";
import { queryRows, withViewer, type Db } from "../db/client.js";
import { requireUser, type AuthUser, type UserAuthOptions } from "../auth/user-token.js";
import { HttpError } from "../http-error.js";
import { audit } from "../audit.js";
import { loadPreferences } from "../preferences.js";
import { awardSystemKupa } from "./recognitions.js";

declare module "fastify" {
  interface FastifyContextConfig {
    /** Anonim soru rotası: hata kaydına kişi yazılmaz (app.ts). */
    anonim?: boolean;
  }
}

const tags = ["soru-sor"];
const security = [{ crmKullanici: [] }];
const errors = { 400: ErrorResponse, 401: ErrorResponse, 403: ErrorResponse, 404: ErrorResponse, 409: ErrorResponse, 503: ErrorResponse };
/** Anonim soruya dokunan rotalar: hata kaydına kişi eklenmez (istek günlüğü bütün rotalarda kapalı). */
const ANONIM = { config: { anonim: true } } as const;
/**
 * Masaüstünden (/agent/web/questions) anonim soru sorulmaz, anahtarla da işlem yapılmaz: cihaz kimliğiyle gelen
 * bağlantıda bilgisayarın son görülme anı tutulur, sorunun zamanıyla eşleşip soranı ele verebilirdi.
 */
function anonimMasaustundenOlmaz(req: FastifyRequest): void {
  if (req.cihazKullanicisi) throw new HttpError(400, "Anonim sorular yalnızca web hesabından sorulur ve izlenir");
}
/** Merak sorusunun haftası İstanbul takvimiyle. */
const MERAK_TZ = "Europe/Istanbul";
const merakHaftasi = sql`date_trunc('week', now() AT TIME ZONE ${MERAK_TZ})::date`;

const anahtarOzeti = (anahtar: string) => createHash("sha256").update(anahtar, "utf8").digest();

type QRow = {
  id: string;
  tur: "SORU" | "MERAK";
  baslik: string;
  metin: string;
  anonim: boolean;
  soran_id: string | null;
  soran_ad: string | null;
  soran_sehir: string | null;
  hafta: string | null;
  zaman: Date;
  secilen_yanit_id: string | null;
  gizlenme: Date | null;
  gizleme_gerekcesi: string | null;
  yanit_sayisi: number;
};

const Q_SELECT = sql`
  SELECT q.id, q.tur, q.baslik, q.metin, q.anonim, q.soran_id, s.ad_soyad AS soran_ad, s.sehir AS soran_sehir,
         q.hafta::text AS hafta, q.zaman, q.secilen_yanit_id, q.gizlenme, q.gizleme_gerekcesi,
         (SELECT count(*)::int FROM question_answers a WHERE a.soru_id = q.id AND a.gizlenme IS NULL) AS yanit_sayisi
  FROM questions q
  LEFT JOIN employees s ON s.id = q.soran_id`;

function toQuestion(r: QRow, izleyen: string | null): Question {
  return {
    id: r.id,
    tur: r.tur,
    baslik: r.baslik,
    metin: r.metin,
    anonim: r.anonim,
    soran: r.soran_id ? { employee_id: r.soran_id, ad_soyad: r.soran_ad, sehir: r.soran_sehir } : null,
    zaman: r.zaman.toISOString(),
    hafta: r.hafta,
    yanit_sayisi: r.yanit_sayisi,
    cozuldu: r.secilen_yanit_id !== null,
    benim: izleyen !== null && r.soran_id === izleyen,
    gizlendi: r.gizlenme ? { zaman: r.gizlenme.toISOString(), gerekce: r.gizleme_gerekcesi ?? "" } : null,
  };
}

type ARow = {
  id: string;
  yazan_id: string;
  ad_soyad: string | null;
  sehir: string | null;
  metin: string;
  zaman: Date;
  secildi: boolean;
  gizlenme: Date | null;
  gizleme_gerekcesi: string | null;
};

const A_SELECT = sql`
  SELECT a.id, a.yazan_id, e.ad_soyad, e.sehir, a.metin, a.zaman, a.gizlenme, a.gizleme_gerekcesi,
         (q.secilen_yanit_id IS NOT DISTINCT FROM a.id) AS secildi
  FROM question_answers a
  JOIN employees e ON e.id = a.yazan_id
  JOIN questions q ON q.id = a.soru_id`;

function toAnswer(r: ARow, izleyen: string): Answer {
  return {
    id: r.id,
    yazan: { employee_id: r.yazan_id, ad_soyad: r.ad_soyad, sehir: r.sehir },
    metin: r.metin,
    zaman: r.zaman.toISOString(),
    secildi: r.secildi,
    benim: r.yazan_id === izleyen,
    gizlendi: r.gizlenme ? { zaman: r.gizlenme.toISOString(), gerekce: r.gizleme_gerekcesi ?? "" } : null,
  };
}

type Exec = Pick<Db, "execute">;
const rowsOf = async <T>(x: Exec, q: ReturnType<typeof sql>): Promise<T[]> => (await x.execute(q)).rows as T[];
const viewer = (u: AuthUser) => ({ employeeId: u.employeeId, ik: u.roller.has("IK") });

/** İzleyenin görebildiği soru ve yanıtları (RLS: gizleneni İK ve yazan, gelecek Merak sorusunu İK görür). */
async function detail(db: Db, user: AuthUser, id: string) {
  return withViewer(db, viewer(user), async (v) => {
    const [q] = await queryRows<QRow>(v, sql`${Q_SELECT} WHERE q.id = ${id}`);
    if (!q) return null;
    const a = await queryRows<ARow>(v, sql`${A_SELECT} WHERE a.soru_id = ${id} ORDER BY secildi DESC, a.zaman, a.id`);
    return { soru: toQuestion(q, user.employeeId), yanitlar: a.map((r) => toAnswer(r, user.employeeId)) };
  });
}

/** Adıyla sorulan soruya yanıt gelince sorana bildirim. */
async function notifyAsker(w: Exec, soru: { id: string; baslik: string; soran_id: string }, yanitId: string, yazan: string) {
  const dil = (await loadPreferences(w, [soru.soran_id])).get(soru.soran_id)?.dil ?? "tr";
  const [y] = await rowsOf<{ ad: string }>(w, sql`SELECT coalesce(ad_soyad, crm_personel_id) AS ad FROM employees WHERE id = ${yazan}`);
  const baslik = `${dil === "en" ? "New answer" : "Yeni yanıt"}: ${soru.baslik}`;
  const govde = dil === "en" ? `${y?.ad ?? ""} answered your question` : `${y?.ad ?? ""} soruna yanıt yazdı`;
  await w.execute(sql`
    INSERT INTO notifications (alici_id, tur, anahtar, baslik, govde, baglanti)
    VALUES (${soru.soran_id}, 'SORU', ${`soru-yanit:${yanitId}`}, ${baslik.slice(0, 200)}, ${govde.slice(0, 1000)},
            ${JSON.stringify({ ekran: "soru-sor", soru_id: soru.id })}::jsonb)
    ON CONFLICT (alici_id, anahtar) DO NOTHING`);
}

export const questionRoutes = (db: Db, auth: UserAuthOptions | null): FastifyPluginAsyncZod =>
  async (app) => {
    // İstek günlüğü (IP, adres, zaman) bu eklentinin hiçbir rotasında yazılmaz; uyarı ve hatalar yazılır.
    app.addHook("onRoute", (r) => {
      r.logLevel = "warn";
    });
    app.addHook("preHandler", requireUser(db, auth, { izsiz: true }));

    app.get(
      "/questions",
      {
        schema: {
          tags,
          summary: "Sorular: şirket içi soru-cevap akışı",
          description:
            "Yeniden eskiye. `tur=MERAK` Haftanın Merak Sorularını verir (gelecek haftalarınkini yalnızca İK görür). " +
            "`durum=yanitsiz` henüz yanıtı olmayanlar, `durum=benim` adımla sorduklarım (anonim sorularım `POST /questions/mine`). " +
            "Gizlenen soruyu İK ve soran görür. Sayfalama `devam` değerini `once` olarak göndererek yapılır.",
          security,
          querystring: QuestionsQuery,
          response: { 200: QuestionsResponse, ...errors },
        },
      },
      async (req) => {
        const user = req.authUser!;
        const { tur, durum, once, limit } = req.query;
        const rows = await withViewer(db, viewer(user), (v) =>
          queryRows<QRow>(v, sql`${Q_SELECT}
            WHERE q.tur = ${tur}
              AND (${durum} <> 'yanitsiz' OR NOT EXISTS (SELECT 1 FROM question_answers a WHERE a.soru_id = q.id AND a.gizlenme IS NULL))
              AND (${durum} <> 'benim' OR q.soran_id = ${user.employeeId})
              AND (${once ?? null}::uuid IS NULL OR (q.zaman, q.id) < (SELECT zaman, id FROM questions WHERE id = ${once ?? null}::uuid))
            ORDER BY q.zaman DESC, q.id DESC
            LIMIT ${limit + 1}`),
        );
        const sayfa = rows.slice(0, limit);
        return { sorular: sayfa.map((r) => toQuestion(r, user.employeeId)), devam: rows.length > limit ? sayfa[sayfa.length - 1]!.id : null };
      },
    );

    app.get(
      "/questions/merak",
      {
        schema: {
          tags,
          summary: "Haftanın Merak Sorusu",
          description: `Bu haftanın (İstanbul takvimi) Merak sorusu; yoksa null. Hafta içinde yanıtlayan bir kez +${KUPA_PUANI.MERAK} Merak Puanı alır.`,
          security,
          response: { 200: MerakCurrent, ...errors },
        },
      },
      async (req) => {
        const user = req.authUser!;
        return withViewer(db, viewer(user), async (v) => {
          const [h] = await queryRows<{ hafta: string }>(v, sql`SELECT ${merakHaftasi}::text AS hafta`);
          const [q] = await queryRows<QRow>(v, sql`${Q_SELECT} WHERE q.tur = 'MERAK' AND q.hafta = ${h!.hafta}::date AND q.gizlenme IS NULL`);
          const [k] = q
            ? await queryRows<{ var: boolean }>(
                v,
                sql`SELECT EXISTS (SELECT 1 FROM question_answers WHERE soru_id = ${q.id} AND yazan_id = ${user.employeeId}) AS var`,
              )
            : [];
          return { hafta: h!.hafta, soru: q ? toQuestion(q, user.employeeId) : null, katildin: k?.var ?? false, puan: KUPA_PUANI.MERAK };
        });
      },
    );

    app.get(
      "/questions/:id",
      {
        schema: {
          tags,
          summary: "Soru ve yanıtları",
          description: "Seçilen yanıt önce, sonra eskiden yeniye. Gizlenen yanıtı İK ve yazan görür.",
          security,
          params: QuestionParams,
          response: { 200: QuestionDetail, ...errors },
        },
      },
      async (req) => {
        const d = await detail(db, req.authUser!, req.params.id);
        if (!d) throw new HttpError(404, "Soru bulunamadı");
        return d;
      },
    );

    app.post(
      "/questions",
      {
        ...ANONIM,
        schema: {
          tags,
          summary: "Soru sor",
          description:
            "Adıyla ya da anonim. Anonim soruda soranın kimliği, IP adresi ve denetim kaydı tutulmaz; yanıtta bir kez `anahtar` " +
            "döner: yanıtları görmenin (`POST /questions/mine`) ve yanıt seçmenin tek yolu odur, sunucu yalnızca özetini saklar.",
          security,
          body: QuestionCreate,
          response: { 201: QuestionCreated, ...errors },
        },
      },
      async (req, reply) => {
        const user = req.authUser!;
        const b = req.body;
        if (b.anonim) anonimMasaustundenOlmaz(req);
        const id = randomUUID();
        const anahtar = b.anonim ? randomBytes(32).toString("base64url") : null;
        await db.execute(sql`
          INSERT INTO questions (id, tur, baslik, metin, anonim, soran_id, anahtar_ozeti)
          VALUES (${id}, 'SORU', ${b.baslik}, ${b.metin}, ${b.anonim}, ${b.anonim ? null : user.employeeId},
                  ${anahtar ? anahtarOzeti(anahtar) : null})`);
        const [q] = await queryRows<QRow>(db, sql`${Q_SELECT} WHERE q.id = ${id}`);
        reply.code(201);
        return { soru: toQuestion(q!, user.employeeId), anahtar };
      },
    );

    app.post(
      "/questions/mine",
      {
        ...ANONIM,
        schema: {
          tags,
          summary: "Anonim sorularım (anahtarla)",
          description: "Anahtarları verilen anonim sorular; gizlenmiş olsa da gerekçesiyle. Anahtarlar adreste görünmesin diye gövdededir.",
          security,
          body: QuestionsMine,
          response: { 200: QuestionsMineResponse, ...errors },
        },
      },
      async (req) => {
        anonimMasaustundenOlmaz(req);
        const ozetler = new Map(req.body.anahtarlar.map((a) => [anahtarOzeti(a).toString("hex"), a]));
        if (ozetler.size === 0) return { sorular: [] };
        const eslesen = await queryRows<{ id: string; ozet: string }>(
          db,
          sql`SELECT id, encode(anahtar_ozeti, 'hex') AS ozet FROM questions
              WHERE anahtar_ozeti IN (SELECT decode(h, 'hex') FROM unnest(${sql.param([...ozetler.keys()])}::text[]) h)`,
        );
        if (eslesen.length === 0) return { sorular: [] };
        const anahtarOf = new Map(eslesen.map((e) => [e.id, ozetler.get(e.ozet)!]));
        const rows = await queryRows<QRow>(
          db,
          sql`${Q_SELECT} WHERE q.id = ANY(${sql.param([...anahtarOf.keys()])}::uuid[]) ORDER BY q.zaman DESC, q.id DESC`,
        );
        return { sorular: rows.map((r) => ({ ...toQuestion(r, null), anahtar: anahtarOf.get(r.id)! })) };
      },
    );

    app.post(
      "/questions/:id/answers",
      {
        schema: {
          tags,
          summary: "Soruyu yanıtla",
          description:
            "Yanıt adıyladır. Adıyla sorulan soruda sorana bildirim gider. Merak sorusunu kendi haftası içinde yanıtlayan " +
            `bir kez +${KUPA_PUANI.MERAK} Merak Puanı alır (\`merak_puani\`).`,
          security,
          params: QuestionParams,
          body: AnswerCreate,
          response: { 201: AnswerCreated, ...errors },
        },
      },
      async (req, reply) => {
        const user = req.authUser!;
        const { id } = req.params;
        const [q] = await withViewer(db, viewer(user), (v) =>
          queryRows<{ tur: "SORU" | "MERAK"; baslik: string; soran_id: string | null; gizli: boolean; bu_hafta: boolean }>(
            v,
            sql`SELECT tur, baslik, soran_id, gizlenme IS NOT NULL AS gizli,
                       coalesce(tur = 'MERAK' AND hafta = ${merakHaftasi}, false) AS bu_hafta
                FROM questions WHERE id = ${id}`,
          ),
        );
        if (!q) throw new HttpError(404, "Soru bulunamadı");
        if (q.gizli) throw new HttpError(409, "Bu soru gizlendi; yanıtlanamaz");
        const yanitId = randomUUID();
        let merak: string | null = null;
        await db.transaction(async (tx) => {
          // Gizleme soruyu günceller: paylaşımlı kilitle eşzamanlı gizlenen soruya yanıt girmez.
          const [k] = await rowsOf<{ gizli: boolean }>(tx, sql`SELECT gizlenme IS NOT NULL AS gizli FROM questions WHERE id = ${id} FOR SHARE`);
          if (k?.gizli) throw new HttpError(409, "Bu soru gizlendi; yanıtlanamaz");
          await tx.execute(sql`INSERT INTO question_answers (id, soru_id, yazan_id, metin) VALUES (${yanitId}, ${id}, ${user.employeeId}, ${req.body.metin})`);
          if (q.tur === "MERAK" && q.bu_hafta && q.soran_id !== user.employeeId) {
            merak = await awardSystemKupa(tx, {
              alan_id: user.employeeId,
              kupa: "MERAK",
              mesaj: `Haftanın Merak Sorusu: ${q.baslik}`.slice(0, 500),
              kaynak: `merak:${id}`,
            });
          }
          if (q.tur === "SORU" && q.soran_id && q.soran_id !== user.employeeId) {
            await notifyAsker(tx, { id, baslik: q.baslik, soran_id: q.soran_id }, yanitId, user.employeeId);
          }
        });
        const [a] = await queryRows<ARow>(db, sql`${A_SELECT} WHERE a.id = ${yanitId}`);
        reply.code(201);
        return { ...toAnswer(a!, user.employeeId), merak_puani: merak ? KUPA_PUANI.MERAK : null };
      },
    );

    app.post(
      "/questions/:id/accept",
      {
        ...ANONIM,
        schema: {
          tags,
          summary: "En aydınlatıcı yanıtı seç (soran)",
          description:
            `Yanıtı yazana Bilgelik Kupası (+${KUPA_PUANI.BILGELIK}) gider. Bir soruda bir kez seçilir; kendi yanıtın seçilmez. ` +
            "Anonim soruda `anahtar` gerekir; seçen kişinin kimliği yalnızca kendi yanıtını seçmesin diye o an karşılaştırılır, saklanmaz.",
          security,
          params: QuestionParams,
          body: AnswerAccept,
          response: { 200: QuestionDetail, ...errors },
        },
      },
      async (req) => {
        const user = req.authUser!;
        const { id } = req.params;
        const { yanit_id, anahtar } = req.body;
        if (anahtar !== undefined) anonimMasaustundenOlmaz(req);
        await db.transaction(async (tx) => {
          const [q] = await rowsOf<{ tur: string; baslik: string; anonim: boolean; soran_id: string | null; ozet: Buffer | null; secilen: boolean; gizli: boolean }>(
            tx,
            // Seçilen yanıtın yazarı imha edilince yanıt silinir ve seçim boşalır; seçim anı kalır, ikinci Bilgelik Kupası verilmez.
            sql`SELECT tur, baslik, anonim, soran_id, anahtar_ozeti AS ozet, secilen_yanit_id IS NOT NULL OR secim_zamani IS NOT NULL AS secilen,
                       gizlenme IS NOT NULL AS gizli
                FROM questions WHERE id = ${id} FOR UPDATE`,
          );
          if (!q) throw new HttpError(404, "Soru bulunamadı");
          if (q.tur !== "SORU") throw new HttpError(400, "Merak sorusunda yanıt seçilmez");
          const sahibi = q.anonim
            ? q.ozet !== null && anahtar !== undefined && timingSafeEqual(q.ozet, anahtarOzeti(anahtar))
            : q.soran_id === user.employeeId;
          if (!sahibi) throw new HttpError(403, "Yanıtı yalnızca soruyu soran seçer");
          if (q.gizli) throw new HttpError(409, "Bu soru gizlendi; yanıtlanamaz");
          if (q.secilen) throw new HttpError(409, "Bu soruda yanıt zaten seçildi");
          const [a] = await rowsOf<{ yazan_id: string; gizli: boolean }>(
            tx,
            sql`SELECT yazan_id, gizlenme IS NOT NULL AS gizli FROM question_answers WHERE id = ${yanit_id} AND soru_id = ${id}`,
          );
          if (!a || a.gizli) throw new HttpError(404, "Yanıt bulunamadı");
          if (a.yazan_id === user.employeeId) throw new HttpError(400, "Kendi yanıtını seçemezsin");
          await tx.execute(sql`UPDATE questions SET secilen_yanit_id = ${yanit_id}, secim_zamani = now() WHERE id = ${id}`);
          await awardSystemKupa(tx, {
            alan_id: a.yazan_id,
            kupa: "BILGELIK",
            mesaj: `Soru Sor: “${q.baslik}” sorusuna en aydınlatıcı yanıt`.slice(0, 500),
            kaynak: `soru:${id}`,
          });
        });
        return (await detail(db, user, id))!;
      },
    );

    app.post(
      "/questions/merak",
      {
        schema: {
          tags,
          summary: "Haftanın Merak Sorusunu yayımla (İK)",
          description: "Bir hafta (pazartesi, İstanbul takvimi) için bir soru; o haftanın başında herkese açılır. Bu hafta ya da sonrası.",
          security,
          body: MerakCreate,
          response: { 201: Question, ...errors },
        },
      },
      async (req, reply) => {
        const user = req.authUser!;
        if (!user.roller.has("IK")) throw new HttpError(403, "Merak sorusunu yalnızca İK yayımlar");
        const b = req.body;
        if (new Date(`${b.hafta}T00:00:00Z`).getUTCDay() !== 1) throw new HttpError(400, "Hafta bir pazartesi olmalı");
        const id = randomUUID();
        await db.transaction(async (tx) => {
          const [h] = await rowsOf<{ gecmis: boolean; var: boolean }>(
            tx,
            sql`SELECT ${b.hafta}::date < ${merakHaftasi} AS gecmis,
                       EXISTS (SELECT 1 FROM questions WHERE tur = 'MERAK' AND hafta = ${b.hafta}::date AND gizlenme IS NULL) AS var`,
          );
          if (h!.gecmis) throw new HttpError(400, "Geçmiş bir haftaya Merak sorusu yayımlanmaz");
          if (h!.var) throw new HttpError(409, "O haftanın Merak sorusu zaten var");
          await tx.execute(sql`
            INSERT INTO questions (id, tur, baslik, metin, soran_id, hafta)
            VALUES (${id}, 'MERAK', ${b.baslik}, ${b.metin}, ${user.employeeId}, ${b.hafta}::date)`);
          await audit(tx, user.employeeId, "MERAK_YAYINLA", `question:${id}`, { hafta: b.hafta });
        }).catch((e: unknown) => {
          // Aynı haftaya eşzamanlı ikinci yayın (benzersiz indeks).
          for (let x: unknown = e; x && typeof x === "object"; x = (x as { cause?: unknown }).cause) {
            if ((x as { code?: string }).code === "23505") throw new HttpError(409, "O haftanın Merak sorusu zaten var");
          }
          throw e;
        });
        const [q] = await queryRows<QRow>(db, sql`${Q_SELECT} WHERE q.id = ${id}`);
        reply.code(201);
        return toQuestion(q!, user.employeeId);
      },
    );

    app.post(
      "/questions/:id/hide",
      {
        schema: {
          tags,
          summary: "Soruyu gizle (İK)",
          description: "Uygunsuz soru akıştan düşer ve yanıtlanamaz; gerekçe denetim kaydına yazılır. Gizleme geri alınmaz.",
          security,
          params: QuestionParams,
          body: QuestionHide,
          response: { 200: QuestionDetail, ...errors },
        },
      },
      async (req) => {
        const user = req.authUser!;
        if (!user.roller.has("IK")) throw new HttpError(403, "Soruyu ve yanıtı yalnızca İK gizler");
        const { id } = req.params;
        await db.transaction(async (tx) => {
          const res = await tx.execute(sql`
            UPDATE questions SET gizlenme = now(), gizleyen = ${user.employeeId}, gizleme_gerekcesi = ${req.body.gerekce}
            WHERE id = ${id} AND gizlenme IS NULL`);
          if (!res.rowCount) {
            const [var_] = await rowsOf<{ id: string }>(tx, sql`SELECT id FROM questions WHERE id = ${id}`);
            throw var_ ? new HttpError(409, "Bu soru zaten gizlendi") : new HttpError(404, "Soru bulunamadı");
          }
          await audit(tx, user.employeeId, "SORU_GIZLE", `question:${id}`, { gerekce: req.body.gerekce });
        });
        return (await detail(db, user, id))!;
      },
    );

    app.post(
      "/questions/answers/:id/hide",
      {
        schema: {
          tags,
          summary: "Yanıtı gizle (İK)",
          description: "Uygunsuz yanıt akıştan düşer; gerekçe yazana görünür ve denetim kaydına yazılır. Gizleme geri alınmaz.",
          security,
          params: QuestionParams,
          body: QuestionHide,
          response: { 200: Answer, ...errors },
        },
      },
      async (req) => {
        const user = req.authUser!;
        if (!user.roller.has("IK")) throw new HttpError(403, "Soruyu ve yanıtı yalnızca İK gizler");
        const { id } = req.params;
        await db.transaction(async (tx) => {
          const res = await tx.execute(sql`
            UPDATE question_answers SET gizlenme = now(), gizleyen = ${user.employeeId}, gizleme_gerekcesi = ${req.body.gerekce}
            WHERE id = ${id} AND gizlenme IS NULL`);
          if (!res.rowCount) {
            const [var_] = await rowsOf<{ id: string }>(tx, sql`SELECT id FROM question_answers WHERE id = ${id}`);
            throw var_ ? new HttpError(409, "Bu yanıt zaten gizlendi") : new HttpError(404, "Yanıt bulunamadı");
          }
          await audit(tx, user.employeeId, "YANIT_GIZLE", `question-answer:${id}`, { gerekce: req.body.gerekce });
        });
        const [a] = await queryRows<ARow>(db, sql`${A_SELECT} WHERE a.id = ${id}`);
        return toAnswer(a!, user.employeeId);
      },
    );
  };
