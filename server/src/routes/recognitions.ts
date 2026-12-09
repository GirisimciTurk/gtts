/**
 * Takdir jetonları ve kupalar (SynergyHub 2. aşama; migrations/0048_takdir.sql). Her çalışan haftada
 * HAFTALIK_JETON kupa verir, bir kişiye en fazla KISI_BASI_HAFTALIK. Kupalar şirket içi akışta herkese
 * görünür (RLS: gizlenen kupayı İK, veren ve alan görür); alan kişiye bildirim gider. İK uygunsuz kupayı
 * gerekçesiyle gizler. Sistem kupaları (Bilgelik, Merak, Sinerji) sonraki aşamalarda awardSystemKupa ile verilir.
 */
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import {
  ErrorResponse,
  HAFTALIK_JETON,
  KISI_BASI_HAFTALIK,
  KUPA_PUANI,
  KUPALAR,
  SISTEM_KUPALARI,
  RecognitionCreate,
  RecognitionHide,
  RecognitionParams,
  RecognitionPeopleResponse,
  Recognition,
  RecognitionsMeResponse,
  RecognitionsQuery,
  RecognitionsResponse,
  type Kupa,
} from "@gtts/api";
import { queryRows, withViewer, type Db } from "../db/client.js";
import { requireUser, type AuthUser, type UserAuthOptions } from "../auth/user-token.js";
import { HttpError } from "../http-error.js";
import { audit } from "../audit.js";
import { loadPreferences } from "../preferences.js";

const tags = ["takdir"];
const security = [{ crmKullanici: [] }];
const errors = { 400: ErrorResponse, 401: ErrorResponse, 403: ErrorResponse, 404: ErrorResponse, 409: ErrorResponse, 503: ErrorResponse };

/** Bildirimdeki kupa adları. */
const KUPA_ADI: Record<Kupa, { tr: string; en: string }> = {
  SORUN_COZME: { tr: "Sorun Çözme Kupası", en: "Problem Solver Cup" },
  INOVASYON: { tr: "İnovasyon Kupası", en: "Innovation Cup" },
  KRIZ: { tr: "Kriz Kurtarma Kupası", en: "Crisis Rescue Cup" },
  BILGELIK: { tr: "Bilgelik Kupası", en: "Wisdom Cup" },
  MERAK: { tr: "Merak Puanı", en: "Curiosity Points" },
  SINERJI: { tr: "Sinerji Kupası", en: "Synergy Cup" },
  ACIK_GOREV: { tr: "Açık Görev Kupası", en: "Open Task Cup" },
};

type Row = {
  id: string;
  kupa: Kupa;
  puan: number;
  mesaj: string;
  zaman: Date;
  gizlenme: Date | null;
  gizleme_gerekcesi: string | null;
  veren_id: string | null;
  veren_ad: string | null;
  veren_sehir: string | null;
  alan_id: string;
  alan_ad: string | null;
  alan_sehir: string | null;
};

const SELECT = sql`
  SELECT r.id, r.kupa, r.puan, r.mesaj, r.zaman, r.gizlenme, r.gizleme_gerekcesi,
         r.veren_id, v.ad_soyad AS veren_ad, v.sehir AS veren_sehir,
         r.alan_id, a.ad_soyad AS alan_ad, a.sehir AS alan_sehir
  FROM recognitions r
  JOIN employees a ON a.id = r.alan_id
  LEFT JOIN employees v ON v.id = r.veren_id`;

function toRecognition(r: Row): Recognition {
  return {
    id: r.id,
    kupa: r.kupa,
    puan: r.puan,
    mesaj: r.mesaj,
    veren: r.veren_id ? { employee_id: r.veren_id, ad_soyad: r.veren_ad, sehir: r.veren_sehir } : null,
    alan: { employee_id: r.alan_id, ad_soyad: r.alan_ad, sehir: r.alan_sehir },
    zaman: r.zaman.toISOString(),
    gizlendi: r.gizlenme ? { zaman: r.gizlenme.toISOString(), gerekce: r.gizleme_gerekcesi ?? "" } : null,
  };
}

/** İşlem içinde de çalışan sorgu (queryRows havuzu kullanır, işlemi görmez). */
type Exec = Pick<Db, "execute">;
const rowsOf = async <T>(x: Exec, q: ReturnType<typeof sql>): Promise<T[]> => (await x.execute(q)).rows as T[];

/** Bir saat dilimine göre bu haftanın pazartesisi. */
const haftaSql = (saatDilimi: string) => sql`date_trunc('week', now() AT TIME ZONE ${saatDilimi})::date`;

/** Alana bildirim, alanın dilinde; okuma ve yazma `w` (işlem) üzerinden. */
async function notifyReceiver(w: Exec, id: string, alan: string, kupa: Kupa, veren: string | null) {
  const dil = (await loadPreferences(w, [alan])).get(alan)?.dil ?? "tr";
  const ad = KUPA_ADI[kupa][dil];
  const puan = KUPA_PUANI[kupa];
  let kim = "";
  if (veren) {
    const [v] = await rowsOf<{ ad: string }>(w, sql`SELECT coalesce(ad_soyad, crm_personel_id) AS ad FROM employees WHERE id = ${veren}`);
    kim = v?.ad ?? "";
  }
  const baslik = `${ad} (+${puan})`;
  const govde = veren
    ? dil === "en" ? `${kim} sent you a cup` : `${kim} sana kupa gönderdi`
    : dil === "en" ? "You earned a cup" : "Kupa kazandın";
  await w.execute(sql`
    INSERT INTO notifications (alici_id, tur, anahtar, baslik, govde, baglanti)
    VALUES (${alan}, 'TAKDIR', ${`takdir:${id}`}, ${baslik.slice(0, 200)}, ${govde.slice(0, 1000)},
            ${JSON.stringify({ ekran: "takdir", kupa_id: id })}::jsonb)
    ON CONFLICT (alici_id, anahtar) DO NOTHING`);
}

/**
 * Sistem kupası (Bilgelik, Merak, Sinerji): `kaynak` aynı olayın aynı kişiye iki kez ödüllendirilmesini
 * önler. Verildiyse kimliği, daha önce verilmişse null döner.
 */
export async function awardSystemKupa(
  w: Exec,
  k: { alan_id: string; kupa: (typeof SISTEM_KUPALARI)[number]; mesaj: string; kaynak: string },
): Promise<string | null> {
  const id = randomUUID();
  const res = await w.execute(sql`
    INSERT INTO recognitions (id, alan_id, veren_id, kupa, puan, mesaj, hafta, kaynak)
    SELECT ${id}, e.id, NULL, ${k.kupa}, ${KUPA_PUANI[k.kupa]}, ${k.mesaj}, date_trunc('week', now() AT TIME ZONE e.saat_dilimi)::date, ${k.kaynak}
    FROM employees e WHERE e.id = ${k.alan_id}
    ON CONFLICT (alan_id, kupa, kaynak) WHERE kaynak IS NOT NULL DO NOTHING`);
  if (!res.rowCount) return null;
  await notifyReceiver(w, id, k.alan_id, k.kupa, null);
  return id;
}

async function meSummary(db: Db, user: AuthUser) {
  const [h] = await queryRows<{ hafta: string; ay: string }>(
    db,
    sql`SELECT ${haftaSql(user.saatDilimi)}::text AS hafta, date_trunc('month', now() AT TIME ZONE ${user.saatDilimi})::date::text AS ay`,
  );
  const verilen = await queryRows<{ employee_id: string; adet: number }>(
    db,
    sql`SELECT alan_id AS employee_id, count(*)::int AS adet FROM recognitions
        WHERE veren_id = ${user.employeeId} AND hafta = ${h!.hafta}::date GROUP BY alan_id ORDER BY alan_id`,
  );
  const alinan = await queryRows<{ kupa: Kupa; adet: number; puan: number; ay_adet: number; ay_puan: number }>(
    db,
    sql`SELECT kupa, count(*)::int AS adet, sum(puan)::int AS puan,
               count(*) FILTER (WHERE zaman >= (${h!.ay}::date::timestamp AT TIME ZONE ${user.saatDilimi}))::int AS ay_adet,
               coalesce(sum(puan) FILTER (WHERE zaman >= (${h!.ay}::date::timestamp AT TIME ZONE ${user.saatDilimi})), 0)::int AS ay_puan
        FROM recognitions WHERE alan_id = ${user.employeeId} AND gizlenme IS NULL GROUP BY kupa`,
  );
  const harcanan = verilen.reduce((t, v) => t + v.adet, 0);
  const kupaBasina = Object.fromEntries(KUPALAR.map((k) => [k, alinan.find((a) => a.kupa === k)?.adet ?? 0])) as Record<Kupa, number>;
  return {
    hafta: h!.hafta,
    haftalik_jeton: HAFTALIK_JETON,
    kalan_jeton: Math.max(0, HAFTALIK_JETON - harcanan),
    kisi_basi_haftalik: KISI_BASI_HAFTALIK,
    bu_hafta_verilen: verilen,
    aldiklarim: {
      toplam: { adet: alinan.reduce((t, a) => t + a.adet, 0), puan: alinan.reduce((t, a) => t + a.puan, 0) },
      bu_ay: { adet: alinan.reduce((t, a) => t + a.ay_adet, 0), puan: alinan.reduce((t, a) => t + a.ay_puan, 0) },
      kupa_basina: kupaBasina,
    },
  };
}

export const recognitionRoutes = (db: Db, auth: UserAuthOptions | null): FastifyPluginAsyncZod =>
  async (app) => {
    app.addHook("preHandler", requireUser(db, auth));

    app.get(
      "/recognitions",
      {
        schema: {
          tags,
          summary: "Kupa akışı: şirket içinde verilen takdir kupaları",
          description:
            "Yeniden eskiye. `kisi` verilirse yalnızca o kişinin aldığı ve verdiği kupalar. Gizlenen kupaları İK, veren ve " +
            "alan görür; `gizlendi` alanında gerekçesiyle. Sayfalama `devam` değerini `once` olarak göndererek yapılır.",
          security,
          querystring: RecognitionsQuery,
          response: { 200: RecognitionsResponse, ...errors },
        },
      },
      async (req) => {
        const user = req.authUser!;
        const { kisi, once, limit } = req.query;
        const rows = await withViewer(db, { employeeId: user.employeeId, ik: user.roller.has("IK") }, (v) =>
          queryRows<Row>(v, sql`${SELECT}
            WHERE (${kisi ?? null}::uuid IS NULL OR r.alan_id = ${kisi ?? null}::uuid OR r.veren_id = ${kisi ?? null}::uuid)
              AND (${once ?? null}::uuid IS NULL OR (r.zaman, r.id) < (SELECT zaman, id FROM recognitions WHERE id = ${once ?? null}::uuid))
            ORDER BY r.zaman DESC, r.id DESC
            LIMIT ${limit + 1}`),
        );
        const sayfa = rows.slice(0, limit);
        return { kupalar: sayfa.map(toRecognition), devam: rows.length > limit ? sayfa[sayfa.length - 1]!.id : null };
      },
    );

    app.get(
      "/recognitions/me",
      {
        schema: {
          tags,
          summary: "Haftalık jeton durumu ve aldığım kupaların toplamı",
          description: `Hafta izleyenin saat dilimiyle pazartesi başlar; haftada ${HAFTALIK_JETON} jeton, bir kişiye en fazla ${KISI_BASI_HAFTALIK}.`,
          security,
          response: { 200: RecognitionsMeResponse, ...errors },
        },
      },
      async (req) => meSummary(db, req.authUser!),
    );

    app.get(
      "/recognitions/people",
      {
        schema: {
          tags,
          summary: "Kupa verilebilecek kişiler",
          description: "Etkin çalışanlar (tam zamanlı ve serbest uzman); izleyen listede yoktur.",
          security,
          response: { 200: RecognitionPeopleResponse, ...errors },
        },
      },
      async (req) => {
        const user = req.authUser!;
        const rows = await queryRows<{ employee_id: string; ad_soyad: string | null; sehir: string | null; birim: string | null }>(
          db,
          sql`SELECT e.id AS employee_id, e.ad_soyad, e.sehir, u.ad AS birim
              FROM employees e
              LEFT JOIN LATERAL (
                SELECT o.ad FROM unit_memberships m JOIN org_units o ON o.id = m.unit_id
                WHERE m.employee_id = e.id AND m.baslangic <= current_date AND (m.bitis IS NULL OR m.bitis > current_date)
                ORDER BY m.baslangic DESC LIMIT 1
              ) u ON true
              WHERE e.aktif AND e.imha_zamani IS NULL AND e.id <> ${user.employeeId} AND e.ad_soyad IS NOT NULL
                AND e.calisma_turu <> 'PAZARLAMACI'
              ORDER BY e.ad_soyad`,
        );
        return { kisiler: rows };
      },
    );

    app.post(
      "/recognitions",
      {
        schema: {
          tags,
          summary: "Kupa ver: bir takdir jetonu harcar",
          description:
            `Sorun çözme (+${KUPA_PUANI.SORUN_COZME}), inovasyon (+${KUPA_PUANI.INOVASYON}) ya da kriz kurtarma (+${KUPA_PUANI.KRIZ}). ` +
            `Haftada ${HAFTALIK_JETON} jeton, bir kişiye en fazla ${KISI_BASI_HAFTALIK}; kendine verilmez. Gerekçe en az 10 karakter. ` +
            "Kupa akışta herkese görünür, alana bildirim gider, denetim kaydına yazılır.",
          security,
          body: RecognitionCreate,
          response: { 201: Recognition, ...errors },
        },
      },
      async (req, reply) => {
        const user = req.authUser!;
        const b = req.body;
        if (b.alan_id === user.employeeId) throw new HttpError(400, "Kendine kupa veremezsin");
        const [alan] = await queryRows<{ aktif: boolean; imha: boolean; pazarlamaci: boolean }>(
          db,
          sql`SELECT aktif, imha_zamani IS NOT NULL AS imha, calisma_turu = 'PAZARLAMACI' AS pazarlamaci FROM employees WHERE id = ${b.alan_id}`,
        );
        if (!alan || alan.imha) throw new HttpError(404, "Çalışan bulunamadı");
        if (!alan.aktif) throw new HttpError(400, "Ayrılmış bir çalışana kupa verilmez");
        // Pazarlamacı şirket dışındandır, topluluk özelliklerine katılmaz (0056_pazarlama.sql).
        if (alan.pazarlamaci) throw new HttpError(400, "Pazarlamacıya kupa verilmez");
        const id = randomUUID();
        await db.transaction(async (tx) => {
          // Aynı kişinin eşzamanlı istekleri haftalık hakkı birlikte aşamasın.
          await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`takdir:${user.employeeId}`}, 0))`);
          const [s] = await rowsOf<{ hafta: string; toplam: number; kisiye: number }>(
            tx,
            sql`WITH h AS (SELECT ${haftaSql(user.saatDilimi)} AS hafta)
                SELECT h.hafta::text AS hafta, count(r.id)::int AS toplam, count(r.id) FILTER (WHERE r.alan_id = ${b.alan_id})::int AS kisiye
                FROM h LEFT JOIN recognitions r ON r.veren_id = ${user.employeeId} AND r.hafta = h.hafta
                GROUP BY h.hafta`,
          );
          if (s!.toplam >= HAFTALIK_JETON) {
            throw new HttpError(409, `Bu haftaki ${HAFTALIK_JETON} jetonunu harcadın; pazartesi yenilenir`);
          }
          if (s!.kisiye >= KISI_BASI_HAFTALIK) {
            throw new HttpError(409, `Bir kişiye haftada en fazla ${KISI_BASI_HAFTALIK} kupa verilir`);
          }
          await tx.execute(sql`
            INSERT INTO recognitions (id, alan_id, veren_id, kupa, puan, mesaj, hafta)
            VALUES (${id}, ${b.alan_id}, ${user.employeeId}, ${b.kupa}, ${KUPA_PUANI[b.kupa]}, ${b.mesaj}, ${s!.hafta}::date)`);
          await audit(tx, user.employeeId, "KUPA_VER", `recognition:${id}`, { alan_id: b.alan_id, kupa: b.kupa });
          await notifyReceiver(tx, id, b.alan_id, b.kupa, user.employeeId);
        });
        const [row] = await queryRows<Row>(db, sql`${SELECT} WHERE r.id = ${id}`);
        reply.code(201);
        return toRecognition(row!);
      },
    );

    app.post(
      "/recognitions/:id/hide",
      {
        schema: {
          tags,
          summary: "Kupayı gizle (İK)",
          description:
            "Uygunsuz kupa akıştan ve puanlardan düşer; verenin haftalık hakkı geri gelmez. Gerekçe veren ve alana görünür, " +
            "denetim kaydına yazılır. Gizleme geri alınmaz.",
          security,
          params: RecognitionParams,
          body: RecognitionHide,
          response: { 200: Recognition, ...errors },
        },
      },
      async (req) => {
        const user = req.authUser!;
        if (!user.roller.has("IK")) throw new HttpError(403, "Kupayı yalnızca İK gizler");
        const { id } = req.params;
        await db.transaction(async (tx) => {
          const res = await tx.execute(sql`
            UPDATE recognitions SET gizlenme = now(), gizleyen = ${user.employeeId}, gizleme_gerekcesi = ${req.body.gerekce}
            WHERE id = ${id} AND gizlenme IS NULL`);
          if (!res.rowCount) {
            const [var_] = await rowsOf<{ id: string }>(tx, sql`SELECT id FROM recognitions WHERE id = ${id}`);
            throw var_ ? new HttpError(409, "Bu kupa zaten gizlendi") : new HttpError(404, "Kupa bulunamadı");
          }
          await audit(tx, user.employeeId, "KUPA_GIZLE", `recognition:${id}`, { gerekce: req.body.gerekce });
        });
        const [row] = await queryRows<Row>(db, sql`${SELECT} WHERE r.id = ${id}`);
        return toRecognition(row!);
      },
    );
  };
