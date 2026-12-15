/**
 * Haftalık Global Demo Day uç noktaları (SynergyHub 7. aşama, 0053_kahve_demo_day.sql). Hafta İstanbul
 * takvimiyledir (pazartesi); oturum cuma 17:00 (İstanbul). Oturumdan önce aday gösterilir ve İK sahneyi kurar;
 * oturum başlayınca sahne kilitlenir, oylama hafta sonuna kadar açıktır.
 */
import { sql } from "drizzle-orm";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import {
  DEMO_BASLANGIC,
  DEMO_ONERI_SINIRI,
  DEMO_SAHNE,
  DEMO_SURE_DK,
  DemoDayQuery,
  DemoDayResponse,
  DemoEntryCreate,
  DemoEntryParams,
  DemoSessionUpdate,
  DemoStageUpdate,
  DemoThanks,
  DemoVote,
  ErrorResponse,
  type DemoEntry,
} from "@gtts/api";
import { queryRows, type Db } from "../db/client.js";
import { requireUser, type AuthUser, type UserAuthOptions } from "../auth/user-token.js";
import { HttpError } from "../http-error.js";
import { audit } from "../audit.js";
import { loadPreferences } from "../preferences.js";

const errors = { 400: ErrorResponse, 401: ErrorResponse, 403: ErrorResponse, 404: ErrorResponse, 409: ErrorResponse, 503: ErrorResponse };
const security = [{ crmKullanici: [] }];
const GUN_MS = 86_400_000;
const YALNIZ_IK = "Demo Day sahnesini ve bağlantılarını yalnızca İK yönetir";

// İstanbul 2016'dan beri sürekli UTC+3 (yaz saati yok): hafta ve oturum anları sabit farkla hesaplanır.
const IST = "+03:00";
/** Anın İstanbul takvimindeki haftasının pazartesisi. */
export function demoHaftasi(an: Date): string {
  const yerel = new Date(an.getTime() + 3 * 3_600_000);
  return new Date(yerel.getTime() - ((yerel.getUTCDay() + 6) % 7) * GUN_MS).toISOString().slice(0, 10);
}
const haftaEkle = (hafta: string, n: number) => new Date(Date.parse(`${hafta}T00:00:00Z`) + n * 7 * GUN_MS).toISOString().slice(0, 10);
/** Haftanın oturumu (cuma 17:00 İstanbul) ve oylamanın kapanışı (pazar bitince). */
export function demoZamanlari(hafta: string) {
  const baslangic = new Date(Date.parse(`${hafta}T${DEMO_BASLANGIC}:00${IST}`) + 4 * GUN_MS);
  return {
    baslangic,
    bitis: new Date(baslangic.getTime() + DEMO_SURE_DK * 60_000),
    kapanis: new Date(Date.parse(`${hafta}T00:00:00${IST}`) + 7 * GUN_MS),
  };
}
const durumu = (hafta: string, an: Date) => {
  const z = demoZamanlari(hafta);
  return an < z.baslangic ? ("ONERI" as const) : an < z.kapanis ? ("OYLAMA" as const) : ("KAPANDI" as const);
};

interface AdayRow {
  id: string;
  sahip_id: string;
  sahip_ad: string | null;
  sahip_sehir: string | null;
  oneren_id: string | null;
  oneren_ad: string | null;
  oneren_sehir: string | null;
  baslik: string;
  aciklama: string;
  baglanti: string | null;
  sira: number | null;
  oy: number;
  zaman: string;
}

export const demoDayRoutes = (db: Db, auth: UserAuthOptions | null, saat: () => Date): FastifyPluginAsyncZod =>
  async (app) => {
    app.addHook("preHandler", requireUser(db, auth));

    async function load(hafta: string, user: AuthUser) {
      const simdi = saat();
      const durum = durumu(hafta, simdi);
      const z = demoZamanlari(hafta);
      const me = user.employeeId;
      const adaylar = await queryRows<AdayRow>(db, sql`
        SELECT d.id, d.sahip_id, s.ad_soyad AS sahip_ad, s.sehir AS sahip_sehir, d.oneren_id, o.ad_soyad AS oneren_ad, o.sehir AS oneren_sehir,
               d.baslik, d.aciklama, d.baglanti, d.sira,
               (SELECT count(*)::int FROM demo_votes v WHERE v.entry_id = d.id) AS oy,
               to_char(d.zaman AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS zaman
        FROM demo_entries d JOIN employees s ON s.id = d.sahip_id LEFT JOIN employees o ON o.id = d.oneren_id
        WHERE d.hafta = ${hafta}::date
        ORDER BY d.sira NULLS LAST, d.zaman, d.id`);
      const [ek] = await queryRows<{ canli: string | null; kayit: string | null; oyum: string | null }>(db, sql`
        SELECT (SELECT canli_baglanti FROM demo_days WHERE hafta = ${hafta}::date) AS canli,
               (SELECT kayit_baglanti FROM demo_days WHERE hafta = ${hafta}::date) AS kayit,
               (SELECT entry_id FROM demo_votes WHERE hafta = ${hafta}::date AND employee_id = ${me}) AS oyum`);
      // Geçen haftanın en iyisi (Başarı Puanı, eşitlikte hepsi) bu haftanın Demo Day'inde teşekkür eder.
      const tesekkur = await queryRows<{ employee_id: string; ad_soyad: string | null; sehir: string | null; metin: string | null }>(db, sql`
        SELECT a.employee_id, e.ad_soyad, e.sehir, t.metin
        FROM achievement_awards a JOIN employees e ON e.id = a.employee_id
        LEFT JOIN demo_thanks t ON t.hafta = ${hafta}::date AND t.employee_id = a.employee_id
        WHERE a.tur = 'HAFTANIN_MVP' AND a.donem = ${haftaEkle(hafta, -1)}::date
        ORDER BY e.ad_soyad, a.employee_id`);
      const sahnede = adaylar.filter((a) => a.sira !== null);
      const enCok = Math.max(0, ...sahnede.map((a) => a.oy));
      const buHafta = demoHaftasi(simdi);
      return {
        hafta,
        baslangic: z.baslangic.toISOString(),
        bitis: z.bitis.toISOString(),
        kapanis: z.kapanis.toISOString(),
        durum,
        canli_baglanti: ek?.canli ?? null,
        kayit_baglanti: ek?.kayit ?? null,
        adaylar: adaylar.map(
          (a): DemoEntry => ({
            id: a.id,
            sahip: { employee_id: a.sahip_id, ad_soyad: a.sahip_ad, sehir: a.sahip_sehir },
            oneren: a.oneren_id ? { employee_id: a.oneren_id, ad_soyad: a.oneren_ad, sehir: a.oneren_sehir } : null,
            baslik: a.baslik,
            aciklama: a.aciklama,
            baglanti: a.baglanti,
            sira: a.sira,
            oy: durum === "ONERI" ? null : a.oy,
            zaman: a.zaman,
          }),
        ),
        oyum: ek?.oyum ?? null,
        kazananlar: durum === "KAPANDI" && enCok > 0 ? sahnede.filter((a) => a.oy === enCok).map((a) => a.id) : [],
        tesekkur: tesekkur.map((t) => ({ calisan: { employee_id: t.employee_id, ad_soyad: t.ad_soyad, sehir: t.sehir }, metin: t.metin })),
        tesekkur_yazabilir: durum !== "KAPANDI" && hafta === buHafta && tesekkur.some((t) => t.employee_id === me),
        yonetebilir: user.roller.has("IK"),
        onceki_hafta: haftaEkle(hafta, -1),
        sonraki_hafta: hafta < buHafta ? haftaEkle(hafta, 1) : null,
      };
    }

    /** Bu haftanın Demo Day'i; oturum başladıysa `kilit` iletisiyle reddeder. */
    function buHaftaOneri(kilit: string) {
      const hafta = demoHaftasi(saat());
      if (durumu(hafta, saat()) !== "ONERI") throw new HttpError(409, kilit);
      return hafta;
    }

    app.get(
      "/demo-day",
      {
        schema: {
          tags: ["topluluk"],
          summary: "Haftanın Demo Day'i: adaylar, sahne, oylama, teşekkür",
          description: "Hafta verilmezse bu hafta (İstanbul). Oy sayıları oylama açılınca görünür; kimin kime oy verdiği görünmez.",
          security,
          querystring: DemoDayQuery,
          response: { 200: DemoDayResponse, ...errors },
        },
      },
      async (req) => load(req.query.hafta ?? demoHaftasi(saat()), req.authUser!),
    );

    app.post(
      "/demo-day/entries",
      {
        schema: {
          tags: ["topluluk"],
          summary: "Bu haftanın Demo Day'ine bir iş aday göster (kendi ya da başkasının)",
          description: `Oturum başlamadan; kişi başına haftada en fazla ${DEMO_ONERI_SINIRI}.`,
          security,
          body: DemoEntryCreate,
          response: { 201: DemoDayResponse, ...errors },
        },
      },
      async (req, reply) => {
        const user = req.authUser!;
        const b = req.body;
        const hafta = buHaftaOneri("Demo Day oturumu başladı; aday gösterme kapandı");
        const [s] = await queryRows<{ id: string }>(db, sql`SELECT id FROM employees WHERE id = ${b.sahip_id} AND aktif AND imha_zamani IS NULL
                                                                    AND calisma_turu <> 'PAZARLAMACI'`);
        if (!s) throw new HttpError(404, "Çalışan bulunamadı");
        await db.transaction(async (tx) => {
          await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`demo-oneri:${user.employeeId}`}))`);
          const [{ n }] = (await tx.execute(sql`
            SELECT count(*)::int AS n FROM demo_entries WHERE hafta = ${hafta}::date AND oneren_id = ${user.employeeId}`)).rows as [{ n: number }];
          if (n >= DEMO_ONERI_SINIRI) throw new HttpError(409, "Bu hafta en fazla 3 iş aday gösterebilirsin");
          await tx.execute(sql`
            INSERT INTO demo_entries (hafta, sahip_id, oneren_id, baslik, aciklama, baglanti)
            VALUES (${hafta}::date, ${b.sahip_id}, ${user.employeeId}, ${b.baslik}, ${b.aciklama}, ${b.baglanti})`);
        });
        return reply.code(201).send(await load(hafta, user));
      },
    );

    app.delete(
      "/demo-day/entries/:id",
      {
        schema: {
          tags: ["topluluk"],
          summary: "Adayı geri çek (gösteren, işin sahibi ya da İK; oturum başlamadan)",
          description: "Sunum gönüllüdür: işin sahibi sahneye alınmış olsa da çekebilir.",
          security,
          params: DemoEntryParams,
          response: { 200: DemoDayResponse, ...errors },
        },
      },
      async (req) => {
        const user = req.authUser!;
        const hafta = buHaftaOneri("Demo Day oturumu başladı; sahne kilitlendi");
        const [d] = await queryRows<{ oneren_id: string | null; sahip_id: string }>(db, sql`
          SELECT oneren_id, sahip_id FROM demo_entries WHERE id = ${req.params.id} AND hafta = ${hafta}::date`);
        if (!d) throw new HttpError(404, "Aday bulunamadı");
        if (d.oneren_id !== user.employeeId && d.sahip_id !== user.employeeId && !user.roller.has("IK")) {
          throw new HttpError(403, "Adayı yalnızca gösteren, işin sahibi ya da İK geri çeker");
        }
        await db.execute(sql`DELETE FROM demo_entries WHERE id = ${req.params.id}`);
        return load(hafta, user);
      },
    );

    app.put(
      "/demo-day/entries/:id/stage",
      {
        schema: {
          tags: ["topluluk"],
          summary: `Adayı sahneye al (1–${DEMO_SAHNE}. sıra) ya da sahneden indir (İK; oturum başlamadan)`,
          description: "Sıra doluysa oradaki iş adaya döner. Sahneye alınan işin sahibine bildirim gider.",
          security,
          params: DemoEntryParams,
          body: DemoStageUpdate,
          response: { 200: DemoDayResponse, ...errors },
        },
      },
      async (req) => {
        const user = req.authUser!;
        if (!user.roller.has("IK")) throw new HttpError(403, YALNIZ_IK);
        const hafta = buHaftaOneri("Demo Day oturumu başladı; sahne kilitlendi");
        const id = req.params.id;
        const { sira } = req.body;
        const sahneye = await db.transaction(async (tx) => {
          await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`demo-sahne:${hafta}`}))`);
          const [d] = (await tx.execute(sql`
            SELECT sahip_id, baslik, sira FROM demo_entries WHERE id = ${id} AND hafta = ${hafta}::date`)).rows as {
            sahip_id: string;
            baslik: string;
            sira: number | null;
          }[];
          if (!d) throw new HttpError(404, "Aday bulunamadı");
          if (sira !== null) await tx.execute(sql`UPDATE demo_entries SET sira = NULL WHERE hafta = ${hafta}::date AND sira = ${sira} AND id <> ${id}`);
          await tx.execute(sql`UPDATE demo_entries SET sira = ${sira} WHERE id = ${id}`);
          await audit(tx, user.employeeId, "DEMO_DAY_SAHNE", `demo_entry:${id}`, { hafta, sira });
          return sira !== null && d.sira === null ? d : null;
        });
        if (sahneye) await notifyPresenter(hafta, id, sahneye.sahip_id, sahneye.baslik);
        return load(hafta, user);
      },
    );

    async function notifyPresenter(hafta: string, id: string, sahip: string, baslik: string) {
      const [e] = await queryRows<{ saat_dilimi: string }>(db, sql`SELECT saat_dilimi FROM employees WHERE id = ${sahip}`);
      const en = (await loadPreferences(db, [sahip])).get(sahip)?.dil === "en";
      const z = demoZamanlari(hafta);
      const yerel = new Intl.DateTimeFormat(en ? "en-US" : "tr-TR", {
        timeZone: e?.saat_dilimi ?? "Europe/Istanbul",
        weekday: "long",
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
      }).format(z.baslangic);
      const metin = en
        ? { b: `You are presenting at Demo Day: ${baslik}`, g: `Friday 17:00 Istanbul (${yerel} your time), a 3-minute presentation. The session link is on the Demo Day screen.` }
        : { b: `Demo Day'de sunuyorsun: ${baslik}`, g: `Cuma 17:00 İstanbul (senin saatinle ${yerel}), 3 dakikalık sunum. Oturum bağlantısı Demo Day ekranında.` };
      await db.execute(sql`
        INSERT INTO notifications (alici_id, tur, anahtar, baslik, govde, baglanti)
        VALUES (${sahip}, 'DEMO_DAY', ${`demo:${id}`}, ${metin.b.slice(0, 200)}, ${metin.g.slice(0, 1000)}, ${JSON.stringify({ ekran: "demo-day", hafta })}::jsonb)
        ON CONFLICT (alici_id, anahtar) DO NOTHING`);
    }

    app.put(
      "/demo-day/vote",
      {
        schema: {
          tags: ["topluluk"],
          summary: "Alkış oyu: sahnedeki bir işe oy ver ya da oyunu değiştir",
          description: "Oturum başlayınca açılır, hafta sonunda (pazar bitince, İstanbul) kapanır. Kendi işine oy verilmez.",
          security,
          body: DemoVote,
          response: { 200: DemoDayResponse, ...errors },
        },
      },
      async (req) => {
        const user = req.authUser!;
        const hafta = demoHaftasi(saat());
        if (durumu(hafta, saat()) !== "OYLAMA") throw new HttpError(409, "Oylama açık değil; Demo Day oturumu başlayınca açılır, hafta sonunda kapanır");
        const [d] = await queryRows<{ sahip_id: string }>(db, sql`
          SELECT sahip_id FROM demo_entries WHERE id = ${req.body.entry_id} AND hafta = ${hafta}::date AND sira IS NOT NULL`);
        if (!d) throw new HttpError(404, "Sahnedeki iş bulunamadı");
        if (d.sahip_id === user.employeeId) throw new HttpError(409, "Kendi işine oy veremezsin");
        await db.execute(sql`
          INSERT INTO demo_votes (hafta, employee_id, entry_id) VALUES (${hafta}::date, ${user.employeeId}, ${req.body.entry_id})
          ON CONFLICT (hafta, employee_id) DO UPDATE SET entry_id = EXCLUDED.entry_id, zaman = now()`);
        return load(hafta, user);
      },
    );

    app.put(
      "/demo-day/session",
      {
        schema: {
          tags: ["topluluk"],
          summary: "Haftanın canlı oturum ve kayıt bağlantısı (İK)",
          security,
          body: DemoSessionUpdate,
          response: { 200: DemoDayResponse, ...errors },
        },
      },
      async (req) => {
        const user = req.authUser!;
        if (!user.roller.has("IK")) throw new HttpError(403, YALNIZ_IK);
        const b = req.body;
        await db.transaction(async (tx) => {
          await tx.execute(sql`
            INSERT INTO demo_days (hafta, canli_baglanti, kayit_baglanti, guncelleyen) VALUES (${b.hafta}::date, ${b.canli_baglanti}, ${b.kayit_baglanti}, ${user.employeeId})
            ON CONFLICT (sirket_id, hafta) DO UPDATE SET canli_baglanti = EXCLUDED.canli_baglanti, kayit_baglanti = EXCLUDED.kayit_baglanti,
              guncelleyen = EXCLUDED.guncelleyen, guncelleme = now()`);
          await audit(tx, user.employeeId, "DEMO_DAY_OTURUM", `demo_day:${b.hafta}`, { canli_baglanti: b.canli_baglanti, kayit_baglanti: b.kayit_baglanti });
        });
        return load(b.hafta, user);
      },
    );

    app.put(
      "/demo-day/thanks",
      {
        schema: {
          tags: ["topluluk"],
          summary: "Teşekkür notu (geçen haftanın en iyisi; bu haftanın Demo Day'inde gösterilir)",
          security,
          body: DemoThanks,
          response: { 200: DemoDayResponse, ...errors },
        },
      },
      async (req) => {
        const user = req.authUser!;
        const hafta = demoHaftasi(saat());
        const [m] = await queryRows<{ ok: number }>(db, sql`
          SELECT 1 AS ok FROM achievement_awards WHERE tur = 'HAFTANIN_MVP' AND donem = ${haftaEkle(hafta, -1)}::date AND employee_id = ${user.employeeId}`);
        if (!m) throw new HttpError(403, "Teşekkür notunu geçen haftanın en iyisi yazar");
        await db.execute(sql`
          INSERT INTO demo_thanks (hafta, employee_id, metin) VALUES (${hafta}::date, ${user.employeeId}, ${req.body.metin})
          ON CONFLICT (hafta, employee_id) DO UPDATE SET metin = EXCLUDED.metin, zaman = now()`);
        return load(hafta, user);
      },
    );
  };
