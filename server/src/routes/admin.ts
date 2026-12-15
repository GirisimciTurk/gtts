/**
 * Yönetim uçları: cihazlar ve ofisler. Yalnızca SISTEM_YONETICISI rolü (CRM token'ındaki `roller`).
 * Şartname v2 → Roller → Sistem yöneticisi: kişi verisine (süreler, olaylar) erişim yoktur; cihaz
 * listesinde yalnızca cihazın sahibinin adı görünür. Her değişiklik audit_log'a yazılır.
 * Cihazı devre dışı bırakmak sertifikasını anında geçersiz kılar (bkz. agent-auth).
 */
import { sql } from "drizzle-orm";
import { z } from "zod";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import {
  AdminDeviceParams,
  AdminDevicesResponse,
  AdminOffice,
  AdminOfficeParams,
  AdminOfficeUpsert,
  AdminHealthResponse,
  AdminOfficesResponse,
  DeleteDeviceRequest,
  DisableDeviceRequest,
  ErrorResponse,
  EVIDENCE_DIFF_STATES,
  EVIDENCE_LINE_TYPES,
  EvidenceSealParams,
  EvidenceSealsQuery,
  EvidenceSealsResponse,
  MyNetworkResponse,
  OfficeNetworkSuggestions,
} from "@gtts/api";
import { queryRows, type Db } from "../db/client.js";
import { requireUser, type UserAuthOptions } from "../auth/user-token.js";
import { HOME_COMPANY, currentCompany } from "../db/company.js";
import { HttpError } from "../http-error.js";
import { audit } from "../audit.js";
import type { RequestStats } from "../metrics.js";
import { lastClosedDay } from "../jobs/daily-compute.js";
import { backupStatus, storageUsage, type AlarmType } from "../jobs/system-health.js";
import { readiness, type ReadinessConfig } from "../jobs/readiness.js";
import type { UpdateManifest } from "../agent/update-manifest.js";
import { RETENTION_YEARS } from "../destruction/person.js";
import { currentNetwork } from "../agent/current-network.js";
import { errorCounts } from "./errors.js";
import type * as pkijs from "pkijs";
import { hasProblems, verifySeals } from "../evidence/seal.js";

/** Ofis ağı önerisi için en az farklı çalışan (ev ağı öneriye düşmesin) ve bakılan gün sayısı. */
export const NETWORK_SUGGESTION_MIN_PEOPLE = 3;
export const NETWORK_SIGHTING_DAYS = 30;
/** "Şu an bağlı olduğum ağ" için bildirimin en eski olabileceği an. */
const CURRENT_NETWORK_MS = 15 * 60 * 1000;

export interface AdminHealthDeps {
  stats: RequestStats;
  /** Ek deposuna ayrılan alan (bayt). */
  quotaBytes: number;
  /** Kurulum hazırlık listesinin sunucu ayarlarından gelen kısmı. */
  readiness: ReadinessConfig;
  /** Paket deposundaki ajan sürümü (Cihazlar sayfası, güncel olmayanlar). */
  updates?: UpdateManifest | null;
  /** Günlük mühürler: TSA tanımlı mı, doğrulamada güvenilen TSA kökleri. */
  evidence?: { tsa: boolean; trusted: readonly pkijs.Certificate[] };
}

interface AlarmRow {
  id: string;
  tur: AlarmType;
  hedef: string;
  baslangic: Date;
  bitis: Date | null;
  ayrinti: Record<string, string | number | null>;
}
const alarm = (r: AlarmRow) => ({
  id: Number(r.id), tur: r.tur, hedef: r.hedef, baslangic: r.baslangic.toISOString(), bitis: iso(r.bitis), ayrinti: r.ayrinti,
});

/** Oturum açıkken gelen olaylar: bunlardan sonra 15 dakikadan uzun sessizlik bir kesintidir. */
const ACTIVE_EVENTS = ["LOGON", "UNLOCK", "WAKE", "IDLE_END", "HEARTBEAT"];

const errors = { 400: ErrorResponse, 401: ErrorResponse, 403: ErrorResponse, 404: ErrorResponse, 503: ErrorResponse };
const security = [{ crmKullanici: [] }];
const iso = (d: Date | null) => d?.toISOString() ?? null;

export const adminRoutes = (db: Db, auth: UserAuthOptions | null, health: AdminHealthDeps): FastifyPluginAsyncZod =>
  async (app) => {
    app.addHook("preHandler", requireUser(db, auth));
    app.addHook("preHandler", async (req) => {
      if (!req.authUser?.roller.has("SISTEM_YONETICISI")) throw new HttpError(403, "Bu işlem için sistem yöneticisi rolü gerekli");
      // The server's own health (storage, backup, API load) covers every company: only the first one runs it.
      if (req.routeOptions.url?.endsWith("/admin/health") && currentCompany() !== HOME_COMPANY) {
        throw new HttpError(403, "Sistem sağlığını yalnızca SyncHUB'ı işleten şirket görür");
      }
    });

    app.get(
      "/admin/health",
      {
        schema: {
          tags: ["yönetim"],
          summary: "Sistem sağlığı: alarmlar, API hata oranı, ajan kesintileri, kuyruk, imha ve depo",
          description: "Kişi bazında veri dönmez; yalnızca sayılar ve ofis kodları.",
          security,
          response: { 200: AdminHealthResponse, ...errors },
        },
      },
      async () => {
        const now = new Date();
        const n = now.toISOString();
        const [hazirlik, acik, kapanan, [ajan], [kuyruk], [imha], kullanilan, [kisi], yedek, hatalar] = await Promise.all([
          readiness(db, health.readiness, now),
          queryRows<AlarmRow>(db, sql`
            SELECT id::text, tur, hedef, baslangic, bitis, ayrinti FROM system_alarms
            WHERE bitis IS NULL ORDER BY baslangic DESC`),
          queryRows<AlarmRow>(db, sql`
            SELECT id::text, tur, hedef, baslangic, bitis, ayrinti FROM system_alarms
            WHERE bitis IS NOT NULL AND bitis >= ${n}::timestamptz - interval '30 days'
            ORDER BY bitis DESC LIMIT 50`),
          queryRows<{ kesinti: number; cihaz: number; durdurma: number }>(db, sql`
            WITH ev AS (
              SELECT a.device_id, a.tip, a.cihaz_zamani AS t, e.saat_dilimi, e.mesai_baslangic, e.mesai_bitis, e.calisma_gunleri,
                     lead(a.cihaz_zamani) OVER (PARTITION BY a.device_id ORDER BY a.cihaz_zamani, a.id) AS sonraki
              FROM agent_events a JOIN employees e ON e.id = a.employee_id
              WHERE a.sunucu_zamani >= ${n}::timestamptz - interval '25 hours'
                AND a.cihaz_zamani >= ${n}::timestamptz - interval '25 hours'
            ), mesaide AS (
              SELECT * FROM ev
              WHERE t >= ${n}::timestamptz - interval '24 hours'
                AND mesai_baslangic IS NOT NULL AND mesai_bitis IS NOT NULL
                AND (t AT TIME ZONE saat_dilimi)::time >= mesai_baslangic
                AND (t AT TIME ZONE saat_dilimi)::time < mesai_bitis
                AND extract(isodow FROM t AT TIME ZONE saat_dilimi)::int = ANY(calisma_gunleri)
            )
            SELECT count(*) FILTER (WHERE tip = ANY(${`{${ACTIVE_EVENTS.join(",")}}`}::text[])
                                      AND coalesce(sonraki, ${n}::timestamptz) - t > interval '15 minutes')::int AS kesinti,
                   count(DISTINCT device_id) FILTER (WHERE tip = ANY(${`{${ACTIVE_EVENTS.join(",")}}`}::text[])
                                      AND coalesce(sonraki, ${n}::timestamptz) - t > interval '15 minutes')::int AS cihaz,
                   count(*) FILTER (WHERE tip = 'AGENT_STOP')::int AS durdurma
            FROM mesaide`),
          queryRows<{ gun: number; en_eski: string | null }>(db, sql`
            SELECT count(*)::int AS gun, extract(epoch FROM ${n}::timestamptz - min(q.eklenme))::bigint::text AS en_eski
            FROM recompute_queue q JOIN employees e ON e.id = q.employee_id
            WHERE q.is_gunu <= ${lastClosedDay(n, sql`e.saat_dilimi`)}`),
          queryRows<{ bekleyen: number; en_eski: Date | null; son: Date | null }>(db, sql`
            SELECT count(*) FILTER (WHERE durum = 'ONAYLANDI')::int AS bekleyen,
                   min(onay_zamani) FILTER (WHERE durum = 'ONAYLANDI') AS en_eski,
                   max(imha_zamani) FILTER (WHERE durum = 'TAMAMLANDI') AS son
            FROM attachment_destructions`),
          storageUsage(db),
          queryRows<{ bekleyen: number; son: Date | null }>(db, sql`
            SELECT (SELECT count(*)::int FROM employees
                    WHERE ayrilis IS NOT NULL AND imha_zamani IS NULL
                      AND (ayrilis + make_interval(years => ${RETENTION_YEARS}))::date <= (${n}::timestamptz AT TIME ZONE saat_dilimi)::date) AS bekleyen,
                   (SELECT max(imha_zamani) FROM person_destructions) AS son`),
          backupStatus(db),
          errorCounts(db, now),
        ]);
        return {
          olcum_zamani: n,
          hazirlik,
          alarmlar: { acik: acik.map(alarm), kapanan: kapanan.map(alarm) },
          api: health.stats.snapshot(),
          ajan: { heartbeat_kesintisi: ajan?.kesinti ?? 0, kesinti_olan_cihaz: ajan?.cihaz ?? 0, ajan_durdurma: ajan?.durdurma ?? 0 },
          kuyruk: { bekleyen_gun: kuyruk?.gun ?? 0, en_eski_bekleme_sn: kuyruk?.en_eski == null ? null : Number(kuyruk.en_eski) },
          imha: { bekleyen_emir: imha?.bekleyen ?? 0, en_eski_emir: iso(imha?.en_eski ?? null), son_tamamlanan: iso(imha?.son ?? null),
            suresi_dolan_kisi: kisi?.bekleyen ?? 0, son_kisi_imhasi: iso(kisi?.son ?? null) },
          yedek: {
            son_basarili: iso(yedek.son_basarili),
            son_deneme: iso(yedek.son_deneme),
            son_durum: yedek.son_durum as "BASARILI" | "HATALI" | null,
          },
          depo: {
            kullanilan_bayt: kullanilan,
            kota_bayt: health.quotaBytes,
            oran: health.quotaBytes > 0 ? Math.round((kullanilan / health.quotaBytes) * 1000) / 1000 : 0,
          },
          hatalar,
        };
      },
    );

    app.get(
      "/admin/devices",
      { schema: { tags: ["yönetim"], summary: "Kayıtlı cihazlar (silinenler dahil)", security, response: { 200: AdminDevicesResponse, ...errors } } },
      async () => {
        const rows = await queryRows<{
          id: string; crm_personel_id: string; ad_soyad: string | null; platform: "windows" | "macos" | "linux";
          sahiplik: "SIRKET" | "KISISEL"; cihaz_adi: string | null; ofis_kodu: string | null; kayit_zamani: Date;
          sertifika_bitis: Date | null; aktif: boolean; devre_disi_zamani: Date | null; devre_disi_gerekce: string | null;
          silinme_zamani: Date | null; silinme_gerekce: string | null; komut_iletildi: Date | null; son_baglanti: Date | null;
          ajan_surumu: string | null;
        }>(
          db,
          sql`SELECT d.id, e.crm_personel_id, e.ad_soyad, d.platform, d.sahiplik, d.cihaz_adi, o.kod AS ofis_kodu,
                     d.kayit_zamani, d.sertifika_bitis, d.aktif, d.devre_disi_zamani, d.devre_disi_gerekce,
                     d.silinme_zamani, d.silinme_gerekce, d.komut_iletildi, d.son_baglanti, d.ajan_surumu
              FROM devices d JOIN employees e ON e.id = d.employee_id LEFT JOIN offices o ON o.id = d.office_id
              ORDER BY d.silinme_zamani IS NOT NULL, d.aktif DESC, e.ad_soyad NULLS LAST, d.kayit_zamani DESC`,
        );
        return {
          cihazlar: rows.map((r) => ({
            id: r.id,
            sahip: { crm_personel_id: r.crm_personel_id, ad_soyad: r.ad_soyad },
            platform: r.platform,
            sahiplik: r.sahiplik,
            cihaz_adi: r.cihaz_adi,
            ofis_kodu: r.ofis_kodu,
            kayit_zamani: r.kayit_zamani.toISOString(),
            sertifika_bitis: iso(r.sertifika_bitis),
            aktif: r.aktif,
            durum: r.silinme_zamani ? ("SILINDI" as const) : r.aktif ? ("ETKIN" as const) : ("DEVRE_DISI" as const),
            devre_disi_zamani: iso(r.devre_disi_zamani),
            devre_disi_gerekce: r.devre_disi_gerekce,
            silinme_zamani: iso(r.silinme_zamani),
            silinme_gerekce: r.silinme_gerekce,
            komut_iletildi: iso(r.komut_iletildi),
            son_baglanti: iso(r.son_baglanti),
            ajan_surumu: r.ajan_surumu,
          })),
          son_windows_surumu: (await health.updates?.windows())?.surum ?? null,
        };
      },
    );

    /** Cihaz yoksa 404, silinmişse 409 (silinen cihaz değiştirilemez). */
    const liveDevice = async (id: string) => {
      const [d] = await queryRows<{ silindi: boolean }>(db, sql`SELECT silinme_zamani IS NOT NULL AS silindi FROM devices WHERE id = ${id}`);
      if (!d) throw new HttpError(404, "Cihaz bulunamadı");
      if (d.silindi) throw new HttpError(409, "Cihaz silinmiş; değiştirilemez");
    };

    app.post(
      "/admin/devices/:id/disable",
      {
        schema: {
          tags: ["yönetim"],
          summary: "Cihazı uzaktan devre dışı bırakır",
          description:
            "Sertifikası anında geçersiz olur. Ajan bir sonraki bağlantısında (en geç birkaç dakika) olay toplamayı durdurur, " +
            "masaüstü uygulamalarını kapatır ve yeniden etkinleştirilmeyi bekler.",
          security,
          params: AdminDeviceParams,
          body: DisableDeviceRequest,
          response: { 204: z.null(), ...errors, 409: ErrorResponse },
        },
      },
      async (req, reply) => {
        await liveDevice(req.params.id);
        await db.execute(sql`
          UPDATE devices SET aktif = false, devre_disi_zamani = now(), devre_disi_gerekce = ${req.body.gerekce}, komut_iletildi = NULL
          WHERE id = ${req.params.id}`);
        await audit(db, req.authUser!.employeeId, "CIHAZ_DEVRE_DISI", `device:${req.params.id}`, { gerekce: req.body.gerekce });
        return reply.code(204).send(null);
      },
    );

    app.post(
      "/admin/devices/:id/enable",
      {
        schema: {
          tags: ["yönetim"],
          summary: "Devre dışı cihazı yeniden etkinleştirir",
          description: "Ajan 5 dakika içinde fark eder ve toplamaya devam eder. Silinen cihaz etkinleştirilemez (409).",
          security,
          params: AdminDeviceParams,
          response: { 204: z.null(), ...errors, 409: ErrorResponse },
        },
      },
      async (req, reply) => {
        await liveDevice(req.params.id);
        await db.execute(sql`
          UPDATE devices SET aktif = true, devre_disi_zamani = NULL, devre_disi_gerekce = NULL, komut_iletildi = NULL
          WHERE id = ${req.params.id}`);
        await audit(db, req.authUser!.employeeId, "CIHAZ_ETKIN", `device:${req.params.id}`, {});
        return reply.code(204).send(null);
      },
    );

    app.post(
      "/admin/devices/:id/delete",
      {
        schema: {
          tags: ["yönetim"],
          summary: "Cihazı uzaktan siler (geri alınamaz)",
          description:
            "Sertifikası kalıcı olarak geçersiz olur. Ajan bir sonraki bağlantısında masaüstü uygulamalarını kapatır, " +
            "bilgisayardaki SyncHUB kimliğini (anahtar, sertifika, oturum, gönderilmemiş olaylar) siler ve durur. " +
            "Sunucudaki geçmiş kayıtlar silinmez. Bilgisayar yeniden kaydedilirse yeni bir cihaz olur.",
          security,
          params: AdminDeviceParams,
          body: DeleteDeviceRequest,
          response: { 204: z.null(), ...errors, 409: ErrorResponse },
        },
      },
      async (req, reply) => {
        await liveDevice(req.params.id);
        await db.execute(sql`
          UPDATE devices SET aktif = false, devre_disi_zamani = coalesce(devre_disi_zamani, now()),
                 silinme_zamani = now(), silinme_gerekce = ${req.body.gerekce}, komut_iletildi = NULL
          WHERE id = ${req.params.id}`);
        await audit(db, req.authUser!.employeeId, "CIHAZ_SILINDI", `device:${req.params.id}`, { gerekce: req.body.gerekce });
        return reply.code(204).send(null);
      },
    );

    app.get(
      "/admin/evidence-seals",
      {
        schema: {
          tags: ["yönetim"],
          summary: "Günlük mühürler (kurcalanmazlık kanıtı); dogrula=true ile her gün yeniden doğrulanır",
          description: "Kişi verisi dönmez: farklar türe ve duruma göre sayılır. En fazla 366 gün.",
          security,
          querystring: EvidenceSealsQuery,
          response: { 200: EvidenceSealsResponse, ...errors },
        },
      },
      async (req) => {
        const { from, to, dogrula } = req.query;
        const rows = await queryRows<{
          gun: string; kok: string; olay_sayisi: number; denetim_sayisi: number; ek_sayisi: number;
          olusturma: Date; damga_zamani: Date | null; damga_kaynagi: string | null;
        }>(db, sql`
          SELECT gun::text AS gun, kok, olay_sayisi, denetim_sayisi, ek_sayisi, olusturma, damga_zamani, damga_kaynagi
          FROM evidence_seals WHERE gun BETWEEN ${from}::date AND ${to}::date ORDER BY gun`);
        const checks = dogrula ? new Map((await verifySeals(db, { from, to, trusted: health.evidence?.trusted })).map((c) => [c.gun, c])) : null;
        return {
          tsa: health.evidence?.tsa ?? false,
          muhurler: rows.map((r) => {
            const c = checks?.get(r.gun);
            return {
              ...r,
              olusturma: r.olusturma.toISOString(),
              damga_zamani: iso(r.damga_zamani),
              dogrulama: c && {
                tamam: !hasProblems(c),
                zincir: c.zincir,
                kok_tutarli: c.kok_tutarli,
                damga: c.damga.durum,
                ...(c.damga.hata ? { damga_hatasi: c.damga.hata } : {}),
                damga_zinciri: c.damga.zincir,
                farklar: EVIDENCE_LINE_TYPES.flatMap((tur) =>
                  EVIDENCE_DIFF_STATES.map((durum) => ({
                    tur, durum, sayi: c.farklar.filter((f) => f.durum === durum && f.satir.startsWith(`${tur} `)).length,
                  })),
                ).filter((f) => f.sayi > 0),
              },
            };
          }),
        };
      },
    );

    app.get(
      "/admin/evidence-seals/:gun/timestamp",
      {
        schema: {
          tags: ["yönetim"],
          summary: "Mühürün RFC 3161 zaman damgası (DER, TimeStampToken); dışarıda openssl ts -verify ile doğrulanır",
          security,
          params: EvidenceSealParams,
          response: { 200: z.any(), ...errors },
        },
      },
      async (req, reply) => {
        const [m] = await queryRows<{ zaman_damgasi: Buffer | null }>(db, sql`SELECT zaman_damgasi FROM evidence_seals WHERE gun = ${req.params.gun}::date`);
        if (!m?.zaman_damgasi) throw new HttpError(404, "Bu günün zaman damgalı mührü yok");
        return reply
          .header("content-type", "application/timestamp-reply")
          .header("content-disposition", `attachment; filename="gtts-muhur-${req.params.gun}.tsr"`)
          .send(m.zaman_damgasi);
      },
    );

    app.get(
      "/admin/offices",
      { schema: { tags: ["yönetim"], summary: "Ofisler", security, response: { 200: AdminOfficesResponse, ...errors } } },
      async () => {
        const rows = await queryRows<AdminOffice & { macs: string[] }>(
          db,
          sql`SELECT o.kod, o.ad, o.tur, o.ag_gecidi_maclari::text[] AS macs, to_char(o.ogle_baslangic, 'HH24:MI') AS ogle_baslangic,
                     to_char(o.ogle_bitis, 'HH24:MI') AS ogle_bitis, o.saat_dilimi, e.crm_personel_id AS mudur_crm_personel_id
              FROM offices o LEFT JOIN employees e ON e.id = o.mudur_id
              WHERE o.kod IS NOT NULL ORDER BY o.kod`,
        );
        return { ofisler: rows.map(({ macs, ...o }) => ({ ...o, ag_gecidi_maclari: macs })) };
      },
    );

    app.get(
      "/admin/my-network",
      {
        schema: {
          tags: ["yönetim"],
          summary: "İsteyenin bilgisayarının şu an bağlı olduğu ağ geçidi (yeni ofis eklerken)",
          security,
          response: { 200: MyNetworkResponse, ...errors },
        },
      },
      async (req) => {
        const benim = currentNetwork(req.authUser!.employeeId, new Date(Date.now() - CURRENT_NETWORK_MS));
        return { benim: benim ? { mac: benim.mac, zaman: benim.zaman.toISOString() } : null };
      },
    );

    app.get(
      "/admin/offices/:kod/network-suggestions",
      {
        schema: {
          tags: ["yönetim"],
          summary: "Ofis kartına eklenebilecek ağ geçitleri: isteyenin şu anki ağı ve en az 3 çalışanın ortak ağları",
          security,
          params: AdminOfficeParams,
          response: { 200: OfficeNetworkSuggestions, ...errors },
        },
      },
      async (req) => {
        const [o] = await queryRows<{ id: number; macs: string[] }>(
          db,
          sql`SELECT id, ag_gecidi_maclari::text[] AS macs FROM offices WHERE kod = ${req.params.kod}`,
        );
        if (!o) throw new HttpError(404, `Ofis bulunamadı: ${req.params.kod}`);
        const benim = currentNetwork(req.authUser!.employeeId, new Date(Date.now() - CURRENT_NETWORK_MS));
        const oneriler = await queryRows<{ mac: string; kisi_sayisi: number; gun_sayisi: number; son_gun: string }>(
          db,
          sql`SELECT mac::text, count(DISTINCT employee_id)::int AS kisi_sayisi, count(DISTINCT gun)::int AS gun_sayisi, max(gun)::text AS son_gun
              FROM office_network_sightings
              WHERE office_id = ${o.id} AND gun >= current_date - ${NETWORK_SIGHTING_DAYS}::int
                AND NOT (mac = ANY(${sql.param(o.macs)}::macaddr[]))
              GROUP BY mac HAVING count(DISTINCT employee_id) >= ${NETWORK_SUGGESTION_MIN_PEOPLE}
              ORDER BY kisi_sayisi DESC, gun_sayisi DESC, mac LIMIT 10`,
        );
        return {
          benim: benim && !o.macs.includes(benim.mac) ? { mac: benim.mac, zaman: benim.zaman.toISOString() } : null,
          oneriler,
          esik: NETWORK_SUGGESTION_MIN_PEOPLE,
        };
      },
    );

    app.put(
      "/admin/offices/:kod",
      {
        schema: {
          tags: ["yönetim"],
          summary: "Ofis ekler ya da günceller (kod ile; personel kartındaki ofis bu kodla eşlenir)",
          security,
          params: AdminOfficeParams,
          body: AdminOfficeUpsert,
          response: { 200: AdminOffice, ...errors },
        },
      },
      async (req) => {
        const b = req.body;
        try {
          new Intl.DateTimeFormat("en", { timeZone: b.saat_dilimi });
        } catch {
          throw new HttpError(400, `Geçersiz saat dilimi: ${b.saat_dilimi}`);
        }
        if ((b.ogle_baslangic === null) !== (b.ogle_bitis === null)) throw new HttpError(400, "Öğle arası başlangıcı ve bitişi birlikte verilmeli");
        let mudurId: string | null = null;
        if (b.mudur_crm_personel_id) {
          const [m] = await queryRows<{ id: string }>(db, sql`SELECT id FROM employees WHERE crm_personel_id = ${b.mudur_crm_personel_id}`);
          if (!m) throw new HttpError(400, `Ofis müdürü bulunamadı: ${b.mudur_crm_personel_id}`);
          mudurId = m.id;
        }
        const macs = b.ag_gecidi_maclari.map((m) => m.toLowerCase());
        await db.execute(sql`
          INSERT INTO offices (kod, ad, tur, ag_gecidi_maclari, ogle_baslangic, ogle_bitis, saat_dilimi, mudur_id)
          VALUES (${req.params.kod}, ${b.ad}, ${b.tur}, ${sql.param(macs)}::macaddr[], ${b.ogle_baslangic}::time, ${b.ogle_bitis}::time,
                  ${b.saat_dilimi}, ${mudurId})
          ON CONFLICT (sirket_id, kod) DO UPDATE SET ad = EXCLUDED.ad, tur = EXCLUDED.tur, ag_gecidi_maclari = EXCLUDED.ag_gecidi_maclari,
            ogle_baslangic = EXCLUDED.ogle_baslangic, ogle_bitis = EXCLUDED.ogle_bitis, saat_dilimi = EXCLUDED.saat_dilimi,
            mudur_id = EXCLUDED.mudur_id`);
        await audit(db, req.authUser!.employeeId, "OFIS_KAYDET", `office:${req.params.kod}`, { ...b, ag_gecidi_maclari: macs });
        return { kod: req.params.kod, ...b, ag_gecidi_maclari: macs };
      },
    );
  };
