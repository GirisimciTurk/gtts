/**
 * Başarı Puanı uç noktaları (SynergyHub 5. aşama, src/achievements.ts): kişinin aylık BP dökümü ve kademesi,
 * şirket içi onur listesi (Günün Yıldızı, Haftanın En İyisi) ve bir ayın bütün ödülleri (İK ve muhasebe).
 * Kesinleşmemiş günlerin kalemleri kaynaklarından anlık hesaplanır ve `kesin: false` döner.
 */
import { sql, type SQL } from "drizzle-orm";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import {
  AwardsQuery,
  AwardsResponse,
  ErrorResponse,
  HallResponse,
  KADEMELER,
  MyAchievementsQuery,
  MyAchievementsResponse,
  type AchievementEntry,
  type Award,
  type Kademe,
} from "@gtts/api";
import { queryRows, type Db } from "../db/client.js";
import { requireUser, type AuthUser, type UserAuthOptions } from "../auth/user-token.js";
import { HttpError } from "../http-error.js";
import { ayinSonu, gunEkle, kalemlerSql, yerelTarih } from "../achievements.js";

const errors = { 400: ErrorResponse, 401: ErrorResponse, 403: ErrorResponse, 404: ErrorResponse, 503: ErrorResponse };
const security = [{ crmKullanici: [] }];
const odulleriGorur = (u: AuthUser) => u.roller.has("IK") || u.roller.has("MUHASEBE");

interface AwardRow {
  id: string;
  tur: Award["tur"];
  donem: string;
  employee_id: string;
  ad_soyad: string | null;
  sehir: string | null;
  bp: number;
  katki: number | null;
  kademe: Kademe | null;
  tutar: number;
  calisma_turu: string;
  izin_gun: number;
  egitim_butcesi: boolean;
  zaman: Date;
}
const awardSelect = (where: SQL) => sql`
  SELECT w.id, w.tur, w.donem::text AS donem, w.employee_id, e.ad_soyad, e.sehir, w.bp, w.katki, w.kademe,
         w.tutar::float8 AS tutar, w.calisma_turu, w.izin_gun, w.egitim_butcesi, w.zaman
  FROM achievement_awards w JOIN employees e ON e.id = w.employee_id
  WHERE ${where}
  ORDER BY w.donem DESC, w.tur, e.ad_soyad, w.employee_id`;
const toAward = (r: AwardRow): Award => ({
  id: r.id,
  tur: r.tur,
  donem: r.donem,
  calisan: { employee_id: r.employee_id, ad_soyad: r.ad_soyad, sehir: r.sehir },
  bp: r.bp,
  katki: r.katki,
  kademe: r.kademe,
  tutar: r.tutar,
  para_birimi: "USD",
  odeme_turu: r.calisma_turu === "SERBEST" ? "SUCCESS_FEE" : "PERFORMANS_PRIMI",
  izin_gun: r.izin_gun,
  egitim_butcesi: r.egitim_butcesi,
  zaman: r.zaman.toISOString(),
});

/** Kalemlere kaynak başlığı: kart (beyanda beyan edilen kart) başlığı ya da kupa türü. */
const aciklamali = (kalemler: SQL) => sql`
  SELECT x.gun::text AS gun, x.tur, x.miktar, x.bp,
         CASE x.tur WHEN 'KART' THEN t.baslik WHEN 'BEYAN' THEN bt.baslik WHEN 'KUPA' THEN r.kupa END AS aciklama
  FROM (${kalemler}) x
  LEFT JOIN tasks t ON x.tur = 'KART' AND t.id = x.kaynak_id
  LEFT JOIN work_declarations d ON x.tur = 'BEYAN' AND d.id = x.kaynak_id
  LEFT JOIN tasks bt ON bt.id = d.task_id
  LEFT JOIN recognitions r ON x.tur = 'KUPA' AND r.id = x.kaynak_id`;
type KalemRow = Omit<AchievementEntry, "kesin">;
const SAAT_KALEMI = new Set(["MESAI", "BEYAN"]);

export const achievementRoutes = (db: Db, auth: UserAuthOptions | null): FastifyPluginAsyncZod =>
  async (app) => {
    app.addHook("preHandler", requireUser(db, auth));

    const sonGun = async (): Promise<string | null> =>
      (await queryRows<{ son: string | null }>(db, sql`SELECT max(donem)::text AS son FROM achievement_periods WHERE tur = 'GUN'`))[0]?.son ?? null;

    app.get(
      "/me/achievements",
      {
        schema: {
          tags: ["basari"],
          summary: "Kişinin aylık Başarı Puanı dökümü, kademesi ve ödülleri",
          description: "Ay verilmezse bu ay (kişinin saat diliminde). Kesinleşmemiş günler anlık hesaplanır.",
          security,
          querystring: MyAchievementsQuery,
          response: { 200: MyAchievementsResponse, ...errors },
        },
      },
      async (req) => {
        const user = req.authUser!;
        const me = user.employeeId;
        const bugun = yerelTarih(new Date(), user.saatDilimi);
        const buAy = bugun.slice(0, 7);
        const ay = req.query.ay ?? buAy;
        const bas = `${ay}-01`;
        const bit = ayinSonu(ay);
        const son = await sonGun();

        const kesin = await queryRows<KalemRow>(db, aciklamali(sql`
          SELECT employee_id, gun, tur, miktar, bp, kaynak_id FROM achievement_entries
          WHERE employee_id = ${me} AND gun BETWEEN ${bas}::date AND ${bit}::date ORDER BY gun, id`));
        // Kesinleşmemiş günler: son kesinleşen günden (hiç yoksa bugünden) bugüne.
        const canliBas = [bas, son ? gunEkle(son, 1) : bugun].sort().at(-1)!;
        const canliBit = [bit, bugun].sort()[0]!;
        const canli = canliBas <= canliBit ? await queryRows<KalemRow>(db, aciklamali(kalemlerSql(canliBas, canliBit, me))) : [];

        const kalemler: AchievementEntry[] = [
          ...kesin.map((k) => ({ ...k, kesin: true })),
          ...canli.sort((a, b) => a.gun.localeCompare(b.gun) || a.tur.localeCompare(b.tur)).map((k) => ({ ...k, kesin: false })),
        ];
        const gunler = new Map<string, { gun: string; bp: number; katki: number; kesin: boolean }>();
        for (const k of kalemler) {
          const g = gunler.get(k.gun) ?? { gun: k.gun, bp: 0, katki: 0, kesin: k.kesin };
          g.bp += k.bp;
          if (!SAAT_KALEMI.has(k.tur)) g.katki += k.bp;
          gunler.set(k.gun, g);
        }
        const toplam = kalemler.reduce((t, k) => t + k.bp, 0);
        const kesinBp = kalemler.filter((k) => k.kesin).reduce((t, k) => t + k.bp, 0);
        const ulasilan = KADEMELER.filter((k) => toplam >= k.esik).at(-1) ?? null;
        const sonraki = KADEMELER.find((k) => toplam < k.esik) ?? null;
        const oduller = await queryRows<AwardRow>(db, awardSelect(sql`w.employee_id = ${me} AND w.donem BETWEEN ${bas}::date AND ${bit}::date`));
        return {
          ay,
          bu_ay: buAy,
          toplam_bp: toplam,
          kesin_bp: kesinBp,
          kademe: ulasilan?.kod ?? null,
          sonraki: sonraki ? { kademe: sonraki.kod, esik: sonraki.esik, kalan: sonraki.esik - toplam } : null,
          gunler: [...gunler.values()].sort((a, b) => a.gun.localeCompare(b.gun)),
          kalemler,
          oduller: oduller.map(toAward),
        };
      },
    );

    app.get(
      "/achievements/hall",
      {
        schema: {
          tags: ["basari"],
          summary: "Onur listesi: son 14 günün yıldızları ve son 8 haftanın en iyileri",
          description: "Şirket içinde herkese açıktır. `rozet`, isteyen son kesinleşen günün yıldızı ya da son haftanın en iyisiyse dolar.",
          security,
          response: { 200: HallResponse, ...errors },
        },
      },
      async (req) => {
        const me = req.authUser!.employeeId;
        const son = await sonGun();
        if (!son) return { yildizlar: [], mvpler: [], son_gun: null, rozet: { yildiz: null, mvp: null } };
        const [h] = await queryRows<{ hafta: string | null }>(db, sql`
          SELECT max(donem)::text AS hafta FROM achievement_periods WHERE tur = 'HAFTA'`);
        const yildizlar = (await queryRows<AwardRow>(db, awardSelect(sql`w.tur = 'GUNUN_YILDIZI' AND w.donem > ${son}::date - 14`))).map(toAward);
        const mvpler = (await queryRows<AwardRow>(db, awardSelect(sql`w.tur = 'HAFTANIN_MVP' AND w.donem > ${son}::date - 56`))).map(toAward);
        return {
          yildizlar,
          mvpler,
          son_gun: son,
          rozet: {
            yildiz: yildizlar.some((o) => o.donem === son && o.calisan.employee_id === me) ? son : null,
            mvp: h?.hafta && mvpler.some((o) => o.donem === h.hafta && o.calisan.employee_id === me) ? h.hafta : null,
          },
        };
      },
    );

    app.get(
      "/achievements/awards",
      {
        schema: {
          tags: ["basari"],
          summary: "Bir ayın bütün Başarı Puanı ödülleri (İK ve muhasebe)",
          description: "Günün Yıldızı, Haftanın En İyisi (haftası o ayda başlayan) ve aylık kademe. Hakedişin girdisidir.",
          security,
          querystring: AwardsQuery,
          response: { 200: AwardsResponse, ...errors },
        },
      },
      async (req) => {
        if (!odulleriGorur(req.authUser!)) throw new HttpError(403, "Başarı ödüllerinin listesini yalnızca İK ve muhasebe görür");
        const { ay } = req.query;
        const oduller = (await queryRows<AwardRow>(db, awardSelect(sql`w.donem BETWEEN ${`${ay}-01`}::date AND ${ayinSonu(ay)}::date`))).map(toAward);
        return { ay, oduller, toplam: Math.round(oduller.reduce((t, o) => t + o.tutar, 0) * 100) / 100 };
      },
    );
  };
