/**
 * Ajan uygulamasının (tepsi penceresi) geçmiş ve toplantı sekmeleri.
 *
 * Geçmiş: bir ayın her günü için geliş, çıkış, net çalışma, geç gelme, erken çıkma ve devamsızlık;
 * kurallar istisna ekranıyla aynıdır (10 dk tolerans, compute/exceptions.ts). Gün kapanmamışsa o ana
 * kadar hesaplanır.
 *
 * Mesai düzeltmesi: geçmişte bir günün geliş/çıkışı yanlışsa çalışan düzeltme ister; talep yöneticiye
 * gider (src/corrections.ts, CRM'deki POST /corrections ile aynı kurallar). Onaylanan düzeltme geçmişte
 * ve gecikme/devamsızlıkta esas alınır.
 *
 * Ayarlar: görüntüleme tercihleri (src/preferences.ts); toplantı bildirimleri alıcının diline ve biçimine göre yazılır.
 *
 * Planlı toplantılar (karar: 2 Aralık 2026): düzenleyen ileri tarihli toplantı oluşturur, katılımcılar
 * kabul ya da reddeder. Düzenleyen ve kabul edenler için takvime 'plan' kaynaklı satır yazılır; toplantı
 * hesaplamada TOPLANTI sayılır. İptal ve ret yalnızca toplantı başlamadan yapılır. Davet, yanıt ve
 * iptal bildirim olarak gider.
 */
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import {
  AccountResponse,
  AgentCorrectionCreate,
  AgentHistoryQuery,
  Correction,
  AgentHistoryResponse,
  AgentMeetingsQuery,
  AgentMeetingsResponse,
  DeviceOwnershipRequest,
  DeviceOwnershipResponse,
  ErrorResponse,
  MeetingAnswerRequest,
  MeetingCreate,
  MeetingParams,
  PlannedMeeting,
  Preferences,
  PreferencesResponse,
  type HistoryDay,
} from "@gtts/api";
import { queryRows, type Db } from "../db/client.js";
import { requireDevice, type AgentAuthOptions } from "../auth/agent-auth.js";
import { accountOf, requestIp } from "../account.js";
import { audit } from "../audit.js";
import { computeEmployeeDay, loadEmployee, type EmployeeRow } from "../compute/recompute.js";
import { subtract } from "../compute/intervals.js";
import { LATE_TOLERANCE_MS } from "../compute/exceptions.js";
import { addDays, businessDayOf, zonedToUtc } from "../compute/tz.js";
import { HttpError } from "../http-error.js";
import { loadPreferences } from "../preferences.js";
import { breakAllowance } from "../compute/break-allowance.js";
import { correctionSelect, createCorrection, toCorrection, type CorrectionRow } from "../corrections.js";
import { mapLimit } from "../map-limit.js";

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
/** Yazma: havuz ya da işlem. */
type Writer = Pick<Tx, "execute">;

const errors = { 400: ErrorResponse, 401: ErrorResponse, 403: ErrorResponse, 404: ErrorResponse, 409: ErrorResponse, 503: ErrorResponse };
const security = [{ cihazSertifikasi: [], ajanToken: [] }];

/** Toplantı en erken şu kadar geçmişten başlatılabilir (form doldurulurken geçen süre). */
const MEETING_PAST_SLACK_MS = 5 * 60 * 1000;
const MEETING_MAX_AHEAD_DAYS = 90;
const MEETING_LIST_DAYS = 30;
const LEAVE_LIKE = new Set(["RAPORLU", "TATIL", "IZIN", "YARIM_GUN_TATIL", "YARIM_GUN_IZIN"]);
/** Aylık geçmişte aynı anda hesaplanan gün sayısı. */
const HISTORY_CONCURRENCY = 4;

const minutes = (ms: number) => Math.ceil(ms / 60_000);

// ───────────── Geçmiş ─────────────

async function historyDay(db: Db, emp: EmployeeRow, tarih: string, now: Date, duzeltme: HistoryDay["duzeltme"]): Promise<HistoryDay> {
  const { result, closed, calendar } = await computeEmployeeDay(db, emp, tarih, now);
  const t = result.totals;
  const expected = calendar.mesai ? subtract(calendar.mesai, calendar.calisilmayan) : [];
  const first = expected[0];
  const last = expected.at(-1);
  const late = first && t.gelis && t.gelis.getTime() > first.baslangic.getTime() + LATE_TOLERANCE_MS;
  const dayOver = closed || !t.devamEdiyor;
  const early =
    last && t.cikis && dayOver && !t.tahminiCikis && t.cikis.getTime() < last.bitis.getTime() - LATE_TOLERANCE_MS;
  return {
    tarih,
    gun_durumu: t.gunDurumu,
    beklenen_baslangic: first?.baslangic.toISOString() ?? null,
    gelis: t.gelis?.toISOString() ?? null,
    cikis: t.cikis?.toISOString() ?? null,
    tahmini_cikis: t.tahminiCikis,
    devam_ediyor: t.devamEdiyor,
    net_calisma_sn: t.netCalismaSn,
    beklenen_sn: t.beklenenSn,
    gec_dk: late ? minutes(t.gelis!.getTime() - first.baslangic.getTime()) : null,
    erken_dk: early ? minutes(last.bitis.getTime() - t.cikis!.getTime()) : null,
    devamsiz: expected.length > 0 && closed && !t.gelis,
    duzeltme,
  };
}

// ───────────── Toplantılar ─────────────

interface MeetingRow {
  id: string;
  duzenleyen_id: string;
  duzenleyen_ad: string | null;
  baslik: string | null;
  baslangic: Date;
  bitis: Date;
  iptal_zamani: Date | null;
}

interface AttendeeRow {
  meeting_id: string;
  employee_id: string;
  ad_soyad: string | null;
  yanit: "BEKLIYOR" | "KATILIYOR" | "KATILMIYOR";
}

async function loadMeetings(db: Db, me: string, where: ReturnType<typeof sql>): Promise<PlannedMeeting[]> {
  const meetings = await queryRows<MeetingRow>(
    db,
    sql`SELECT m.id, m.duzenleyen_id, d.ad_soyad AS duzenleyen_ad, m.baslik, m.baslangic, m.bitis, m.iptal_zamani
        FROM meetings m JOIN employees d ON d.id = m.duzenleyen_id
        WHERE (m.duzenleyen_id = ${me} OR EXISTS (
                 SELECT 1 FROM meeting_attendees a WHERE a.meeting_id = m.id AND a.employee_id = ${me}))
          AND ${where}
        ORDER BY m.baslangic, m.id`,
  );
  if (meetings.length === 0) return [];
  const attendees = await queryRows<AttendeeRow>(
    db,
    sql`SELECT a.meeting_id, a.employee_id, e.ad_soyad, a.yanit
        FROM meeting_attendees a JOIN employees e ON e.id = a.employee_id
        WHERE a.meeting_id = ANY(${sql.param(meetings.map((m) => m.id))}::uuid[])
        ORDER BY e.ad_soyad NULLS LAST`,
  );
  return meetings.map((m) => {
    const list = attendees.filter((a) => a.meeting_id === m.id);
    const ben = m.duzenleyen_id === me;
    return {
      id: m.id,
      baslik: m.baslik,
      baslangic: m.baslangic.toISOString(),
      bitis: m.bitis.toISOString(),
      duzenleyen: { employee_id: m.duzenleyen_id, ad_soyad: m.duzenleyen_ad },
      ben_duzenleyen: ben,
      yanitim: ben ? "KATILIYOR" : (list.find((a) => a.employee_id === me)?.yanit ?? "BEKLIYOR"),
      katilimcilar: list.map((a) => ({ employee_id: a.employee_id, ad_soyad: a.ad_soyad, yanit: a.yanit })),
      iptal: m.iptal_zamani !== null,
    };
  });
}

async function loadMeeting(db: Db, me: string, id: string): Promise<PlannedMeeting> {
  const [m] = await loadMeetings(db, me, sql`m.id = ${id}`);
  if (!m) throw new HttpError(404, "Toplantı bulunamadı");
  return m;
}

/** Toplantının saati, alıcının saat diliminde ve bölge biçiminde: "3 Aralık Perşembe 14:00–15:00". */
function meetingTime(baslangic: Date, bitis: Date, tz: string, p: Preferences): string {
  const gun = new Intl.DateTimeFormat(p.bolge, { timeZone: tz, day: "numeric", month: "long", weekday: "long" }).format(baslangic);
  const saat = new Intl.DateTimeFormat(p.bolge, { timeZone: tz, hour: "2-digit", minute: "2-digit", hourCycle: p.saat_sistemi === 12 ? "h12" : "h23" });
  return `${gun} ${saat.format(baslangic)}–${saat.format(bitis)}`;
}

/** Bildirim başlıkları, alıcının dilinde. */
type MeetingNotice = "davet" | "iptal" | "katiliyor" | "katilmiyor";
const NOTICE: Record<MeetingNotice, Record<Preferences["dil"], (ad: string) => string>> = {
  davet: { tr: (ad) => `Toplantı daveti: ${ad}`, en: (ad) => `Meeting invitation: ${ad}` },
  iptal: { tr: (ad) => `Toplantı iptal edildi: ${ad}`, en: (ad) => `Meeting cancelled: ${ad}` },
  katiliyor: { tr: (ad) => `${ad} toplantıya katılıyor`, en: (ad) => `${ad} accepted the meeting` },
  katilmiyor: { tr: (ad) => `${ad} toplantıya katılmıyor`, en: (ad) => `${ad} declined the meeting` },
};

/** Toplantı bildirimi (alıcının saat dilimi, dili ve bölge biçimiyle). Okuma havuzdan, yazma verilen işlemden. */
async function notifyMeeting(
  db: Db,
  w: Writer,
  alicilar: string[],
  m: { id: string; baslik: string | null; baslangic: Date; bitis: Date },
  anahtar: string,
  tur: MeetingNotice,
  ad: string,
): Promise<void> {
  if (alicilar.length === 0) return;
  const people = await queryRows<{ id: string; saat_dilimi: string }>(
    db,
    sql`SELECT id, saat_dilimi FROM employees WHERE id = ANY(${sql.param(alicilar)}::uuid[]) AND aktif`,
  );
  const prefs = await loadPreferences(db, people.map((p) => p.id));
  for (const p of people) {
    const pref = prefs.get(p.id)!;
    const govde = meetingTime(m.baslangic, m.bitis, p.saat_dilimi, pref) + (m.baslik ? ` · ${m.baslik}` : "");
    await w.execute(sql`
      INSERT INTO notifications (alici_id, tur, anahtar, baslik, govde, baglanti)
      VALUES (${p.id}, 'TOPLANTI', ${anahtar}, ${NOTICE[tur][pref.dil](ad).slice(0, 200)}, ${govde.slice(0, 1000)},
              ${JSON.stringify({ ekran: "toplantilar", toplanti_id: m.id })}::jsonb)
      ON CONFLICT (alici_id, anahtar) DO NOTHING`);
  }
}

async function addToCalendar(w: Writer, employeeId: string, m: { id: string; duzenleyen_id: string; baslangic: Date; bitis: Date }) {
  await w.execute(sql`
    INSERT INTO calendar_events (id, employee_id, harici_id, kaynak, baslangic, bitis, olusturan)
    VALUES (${randomUUID()}, ${employeeId}, ${m.id}, 'plan', ${m.baslangic.toISOString()}, ${m.bitis.toISOString()}, ${m.duzenleyen_id})
    ON CONFLICT (employee_id, kaynak, harici_id) DO NOTHING`);
}

async function removeFromCalendar(w: Writer, meetingId: string, employeeId?: string) {
  await w.execute(sql`
    DELETE FROM calendar_events WHERE kaynak = 'plan' AND harici_id = ${meetingId}
      ${employeeId ? sql`AND employee_id = ${employeeId}` : sql``}`);
}

const adOf = async (db: Db, id: string) =>
  (await queryRows<{ ad: string }>(db, sql`SELECT coalesce(ad_soyad, crm_personel_id) AS ad FROM employees WHERE id = ${id}`))[0]?.ad ?? "";

export const agentAppRoutes = (db: Db, auth: AgentAuthOptions | null): FastifyPluginAsyncZod =>
  async (app) => {
    async function preferencesOf(me: string) {
      const [e] = await queryRows<{
        ulke: string; saat_dilimi: string; ofis: string | null;
        baslangic: string | null; bitis: string | null; gunler: number[]; esnek: boolean;
      }>(
        db,
        sql`SELECT e.ulke, e.saat_dilimi, o.ad AS ofis, to_char(e.mesai_baslangic, 'HH24:MI') AS baslangic,
                   to_char(e.mesai_bitis, 'HH24:MI') AS bitis, e.calisma_gunleri::int[] AS gunler, e.esnek_mesai AS esnek
            FROM employees e LEFT JOIN offices o ON o.id = e.office_id WHERE e.id = ${me}`,
      );
      if (!e) throw new HttpError(404, "Çalışan bulunamadı");
      const [{ kayitli, ...tercihler }, molaDk] = await Promise.all([
        loadPreferences(db, [me]).then((m) => m.get(me)!),
        breakAllowance(db, me, businessDayOf(new Date(), e.saat_dilimi)),
      ]);
      const { ulke, saat_dilimi, ofis, ...mesai } = e;
      return { tercihler, kayitli, crm: { ulke, saat_dilimi, ofis, mesai: { ...mesai, mola_dk: molaDk } } };
    }

    app.addHook("preHandler", requireDevice(db, auth));

    app.get(
      "/agent/history",
      {
        schema: {
          tags: ["ajan"],
          summary: "Geçmiş: bir ayın günleri (geliş, çıkış, net çalışma, geç gelme, erken çıkma, devamsızlık) ve ay toplamı",
          description: "Kurallar istisna ekranıyla aynıdır (10 dk tolerans). Bugün o ana kadar hesaplanır; gelecek günler gelmez.",
          security,
          querystring: AgentHistoryQuery,
          response: { 200: AgentHistoryResponse, ...errors },
        },
      },
      async (req) => {
        const me = req.authDevice!.employeeId;
        const emp = (await loadEmployee(db, me))!;
        const now = new Date();
        const bugun = businessDayOf(now, emp.saatDilimi);
        const ilk = `${req.query.ay}-01`;
        if (ilk > bugun) throw new HttpError(400, "Gelecek bir ay sorgulanamaz");
        const [kart] = await queryRows<{ ise_giris: string | null }>(db, sql`SELECT ise_giris::text FROM employees WHERE id = ${me}`);
        const ise_giris = kart?.ise_giris ?? null;
        const days: string[] = [];
        for (let d = ilk; d.startsWith(req.query.ay) && d <= bugun; d = addDays(d, 1)) {
          if (!ise_giris || d >= ise_giris) days.push(d);
        }
        // Her günün en son mesai düzeltme talebi.
        const duzeltmeler = await queryRows<{
          is_gunu: string;
          id: string;
          durum: "BEKLIYOR" | "ONAYLANDI" | "REDDEDILDI";
          gelis: string | null;
          cikis: string | null;
          gerekce: string;
          karar_gerekcesi: string | null;
        }>(
          db,
          sql`SELECT DISTINCT ON (is_gunu) is_gunu::text, id, durum, yeni_deger->>'gelis' AS gelis, yeni_deger->>'cikis' AS cikis,
                     gerekce, karar_gerekcesi
              FROM corrections
              WHERE employee_id = ${me} AND tur = 'MESAI' AND is_gunu >= ${ilk}::date AND is_gunu <= ${bugun}::date
              ORDER BY is_gunu, talep_zamani DESC`,
        );
        const iso = (t: string | null) => (t ? new Date(t).toISOString() : null);
        const duzeltme = new Map(
          duzeltmeler.map((c) => [
            c.is_gunu,
            { id: c.id, durum: c.durum, gelis: iso(c.gelis), cikis: iso(c.cikis), gerekce: c.gerekce, karar_gerekcesi: c.karar_gerekcesi },
          ]),
        );
        // Her gün ~10 sorgu: ayın günleri sırayla, aynı anda en fazla dördü hesaplanır (havuz 10 bağlantı).
        const gunler = await mapLimit(days, HISTORY_CONCURRENCY, (d) => historyDay(db, emp, d, now, duzeltme.get(d) ?? null));
        const beklenen = gunler.filter((g) => g.beklenen_baslangic !== null);
        return {
          ay: req.query.ay,
          gunler,
          toplam: {
            is_gunu: beklenen.length,
            gelinen_gun: gunler.filter((g) => g.gelis !== null).length,
            gec_gun: gunler.filter((g) => g.gec_dk !== null).length,
            toplam_gec_dk: gunler.reduce((s, g) => s + (g.gec_dk ?? 0), 0),
            erken_gun: gunler.filter((g) => g.erken_dk !== null).length,
            devamsiz_gun: gunler.filter((g) => g.devamsiz).length,
            izinli_gun: gunler.filter((g) => LEAVE_LIKE.has(g.gun_durumu)).length,
            net_calisma_sn: gunler.reduce((s, g) => s + g.net_calisma_sn, 0),
            beklenen_sn: gunler.reduce((s, g) => s + g.beklenen_sn, 0),
          },
        };
      },
    );

    app.get(
      "/agent/account",
      {
        schema: {
          tags: ["ajan"],
          summary: "Hesabım: bu bilgisayarın kayıtlı olduğu kişi, ofisi, birimleri, kişinin cihazları ve son bildirilen ağ",
          description:
            "Masaüstündeki \"Hesabım\" penceresi kullanır; bu_cihaz isteği yapan cihazdır. Bilgisayarın kendi MAC ve IP adresleri sunucuya gönderilmez, pencere onları bilgisayardan okur.",
          security,
          response: { 200: AccountResponse, ...errors },
        },
      },
      async (req) => accountOf(db, req.authDevice!.employeeId, { buCihaz: req.authDevice!.id, ip: requestIp(req) }),
    );

    app.put(
      "/agent/device/ownership",
      {
        schema: {
          tags: ["ajan"],
          summary: "Bu bilgisayar şirket bilgisayarı mı kişisel mi (çalışan Hesabım'dan belirtir)",
          description:
            "Kişisel bilgisayarda yalnızca mesai pencerelerinde kayıt tutulur, şirket bilgisayarında her zaman. Ajan değişiklikten sonra ayarlarını hemen yeniler. Değişiklik denetim kaydına (CIHAZ_SAHIPLIK) eski ve yeni değerle yazılır; sistem yöneticisi panelde cihaz listesinde görür.",
          security,
          body: DeviceOwnershipRequest,
          response: { 200: DeviceOwnershipResponse, ...errors },
        },
      },
      async (req) => {
        const device = req.authDevice!;
        const yeni = req.body.sahiplik;
        return db.transaction(async (tx) => {
          const [row] = (
            await tx.execute(sql`SELECT sahiplik FROM devices WHERE id = ${device.id} FOR UPDATE`)
          ).rows as { sahiplik: "SIRKET" | "KISISEL" }[];
          if (!row) throw new HttpError(404, "Cihaz bulunamadı");
          if (row.sahiplik === yeni) return { sahiplik: yeni, degisti: false };
          await tx.execute(sql`UPDATE devices SET sahiplik = ${yeni} WHERE id = ${device.id}`);
          await audit(tx, device.employeeId, "CIHAZ_SAHIPLIK", `device:${device.id}`, { eski: row.sahiplik, yeni, kaynak: "MASAUSTU" });
          return { sahiplik: yeni, degisti: true };
        });
      },
    );

    app.get(
      "/agent/preferences",
      {
        schema: {
          tags: ["ajan"],
          summary: "Ayarlar: dil, bölge biçimi, saat sistemi, para birimi, haftanın ilk günü; CRM'den gelen ülke ve saat dilimi",
          description: "Kayıt yoksa ülkeden türetilen varsayılan döner (kayitli=false). Ülke ve saat dilimi İK'dan (CRM) gelir, burada değişmez.",
          security,
          response: { 200: PreferencesResponse, ...errors },
        },
      },
      async (req) => preferencesOf(req.authDevice!.employeeId),
    );

    app.put(
      "/agent/preferences",
      {
        schema: {
          tags: ["ajan"],
          summary: "Ayarları kaydeder (yalnızca kendi tercihlerim)",
          security,
          body: Preferences,
          response: { 200: PreferencesResponse, ...errors },
        },
      },
      async (req) => {
        const me = req.authDevice!.employeeId;
        const p = req.body;
        await db.execute(sql`
          INSERT INTO employee_preferences (employee_id, dil, bolge, saat_sistemi, para_birimi, hafta_baslangici)
          VALUES (${me}, ${p.dil}, ${p.bolge}, ${p.saat_sistemi}, ${p.para_birimi}, ${p.hafta_baslangici})
          ON CONFLICT (employee_id) DO UPDATE SET dil = excluded.dil, bolge = excluded.bolge, saat_sistemi = excluded.saat_sistemi,
            para_birimi = excluded.para_birimi, hafta_baslangici = excluded.hafta_baslangici, guncelleme = now()`);
        return preferencesOf(me);
      },
    );

    app.post(
      "/agent/corrections",
      {
        schema: {
          tags: ["ajan"],
          summary: "Kendi günüm için geliş/çıkış düzeltmesi ister (MESAI); talep yöneticiye gider",
          description:
            "Saatler o iş gününün içinde ve geçmişte olmalı. Aynı gün için bekleyen bir mesai düzeltmesi varken yenisi açılamaz (409). " +
            "Onaylanınca gün yeniden hesaplanır; ham veri değişmez.",
          security,
          body: AgentCorrectionCreate,
          response: { 201: Correction, ...errors },
        },
      },
      async (req, reply) => {
        const me = req.authDevice!.employeeId;
        const { tarih, gelis, cikis, gerekce } = req.body;
        const [bekleyen] = await queryRows<{ id: string }>(
          db,
          sql`SELECT id FROM corrections WHERE employee_id = ${me} AND is_gunu = ${tarih}::date AND tur = 'MESAI' AND durum = 'BEKLIYOR'`,
        );
        if (bekleyen) throw new HttpError(409, "Bu gün için onay bekleyen bir düzeltme talebiniz var");
        const id = await createCorrection(db, me, { tarih, degisiklik: { tur: "MESAI", gelis, cikis }, gerekce });
        const [row] = await queryRows<CorrectionRow>(db, sql`${correctionSelect} WHERE c.id = ${id}`);
        return reply.code(201).send(toCorrection(row!, false));
      },
    );

    app.get(
      "/agent/meetings",
      {
        schema: {
          tags: ["ajan"],
          summary: "Planlı toplantılarım: düzenlediğim ya da davet edildiğim (varsayılan bugünden 30 gün)",
          security,
          querystring: AgentMeetingsQuery,
          response: { 200: AgentMeetingsResponse, ...errors },
        },
      },
      async (req) => {
        const me = req.authDevice!.employeeId;
        const emp = (await loadEmployee(db, me))!;
        const bugun = businessDayOf(new Date(), emp.saatDilimi);
        const bas = req.query.baslangic ?? bugun;
        const bit = req.query.bitis ?? addDays(bas, MEETING_LIST_DAYS);
        if (bit < bas) throw new HttpError(400, "Bitiş başlangıçtan önce olamaz");
        if (addDays(bas, 366) < bit) throw new HttpError(400, "En fazla bir yıllık aralık sorgulanır");
        const from = zonedToUtc(bas, "00:00", emp.saatDilimi).toISOString();
        const to = zonedToUtc(addDays(bit, 1), "00:00", emp.saatDilimi).toISOString();
        return { toplantilar: await loadMeetings(db, me, sql`m.baslangic < ${to} AND m.bitis > ${from}`) };
      },
    );

    app.post(
      "/agent/meetings",
      {
        schema: {
          tags: ["ajan"],
          summary: "Toplantı planlar; katılımcılara davet bildirimi gider",
          description: "En fazla 8 saat, 90 gün içinde, 1–50 katılımcı (aktif çalışanlar, düzenleyen hariç).",
          security,
          body: MeetingCreate,
          response: { 201: PlannedMeeting, ...errors },
        },
      },
      async (req, reply) => {
        const me = req.authDevice!.employeeId;
        const now = new Date();
        const baslangic = new Date(req.body.baslangic);
        const bitis = new Date(req.body.bitis);
        if (baslangic.getTime() < now.getTime() - MEETING_PAST_SLACK_MS) throw new HttpError(400, "Geçmiş bir saate toplantı planlanamaz");
        if (baslangic.getTime() > now.getTime() + MEETING_MAX_AHEAD_DAYS * 86_400_000) {
          throw new HttpError(400, `Toplantı en fazla ${MEETING_MAX_AHEAD_DAYS} gün sonrasına planlanır`);
        }
        const katilimcilar = [...new Set(req.body.katilimcilar)].filter((k) => k !== me);
        if (katilimcilar.length === 0) throw new HttpError(400, "En az bir katılımcı seçin");
        const aktif = await queryRows<{ id: string }>(
          db,
          sql`SELECT id FROM employees WHERE aktif AND id = ANY(${sql.param(katilimcilar)}::uuid[])`,
        );
        if (aktif.length !== katilimcilar.length) throw new HttpError(400, "Katılımcılar aktif çalışanlar olmalı");

        const m = { id: randomUUID(), duzenleyen_id: me, baslik: req.body.baslik, baslangic, bitis };
        const ad = await adOf(db, me);
        await db.transaction(async (tx) => {
          await tx.execute(sql`
            INSERT INTO meetings (id, duzenleyen_id, baslik, baslangic, bitis)
            VALUES (${m.id}, ${me}, ${m.baslik}, ${baslangic.toISOString()}, ${bitis.toISOString()})`);
          for (const k of katilimcilar) {
            await tx.execute(sql`INSERT INTO meeting_attendees (meeting_id, employee_id) VALUES (${m.id}, ${k})`);
          }
          await addToCalendar(tx, me, m);
          await notifyMeeting(db, tx, katilimcilar, m, `toplanti:${m.id}:davet`, "davet", ad);
        });
        return reply.code(201).send(await loadMeeting(db, me, m.id));
      },
    );

    app.post(
      "/agent/meetings/:id/answer",
      {
        schema: {
          tags: ["ajan"],
          summary: "Toplantı davetine yanıt (başlamadan önce); düzenleyene bildirim gider",
          security,
          params: MeetingParams,
          body: MeetingAnswerRequest,
          response: { 200: PlannedMeeting, ...errors },
        },
      },
      async (req) => {
        const me = req.authDevice!.employeeId;
        const [m] = await queryRows<MeetingRow & { yanit: string }>(
          db,
          sql`SELECT m.id, m.duzenleyen_id, m.baslik, m.baslangic, m.bitis, m.iptal_zamani, a.yanit
              FROM meetings m JOIN meeting_attendees a ON a.meeting_id = m.id AND a.employee_id = ${me}
              WHERE m.id = ${req.params.id}`,
        );
        if (!m) throw new HttpError(404, "Toplantı bulunamadı");
        if (m.iptal_zamani) throw new HttpError(409, "Toplantı iptal edildi");
        if (m.baslangic <= new Date()) throw new HttpError(409, "Toplantı başladı; yanıt değiştirilemez");
        const yanit = req.body.yanit;
        if (m.yanit !== yanit) {
          const ad = await adOf(db, me);
          await db.transaction(async (tx) => {
            await tx.execute(sql`
              UPDATE meeting_attendees SET yanit = ${yanit}, yanit_zamani = now()
              WHERE meeting_id = ${m.id} AND employee_id = ${me}`);
            if (yanit === "KATILIYOR") await addToCalendar(tx, me, m);
            else await removeFromCalendar(tx, m.id, me);
            await notifyMeeting(
              db,
              tx,
              [m.duzenleyen_id],
              m,
              `toplanti:${m.id}:yanit:${me}:${Date.now()}`,
              yanit === "KATILIYOR" ? "katiliyor" : "katilmiyor",
              ad,
            );
          });
        }
        return loadMeeting(db, me, m.id);
      },
    );

    app.post(
      "/agent/meetings/:id/cancel",
      {
        schema: {
          tags: ["ajan"],
          summary: "Toplantıyı iptal eder (yalnızca düzenleyen, başlamadan önce); katılımcılara bildirim gider",
          security,
          params: MeetingParams,
          response: { 200: PlannedMeeting, ...errors },
        },
      },
      async (req) => {
        const me = req.authDevice!.employeeId;
        const [m] = await queryRows<MeetingRow>(
          db,
          sql`SELECT id, duzenleyen_id, baslik, baslangic, bitis, iptal_zamani FROM meetings WHERE id = ${req.params.id}`,
        );
        if (!m || m.duzenleyen_id !== me) throw new HttpError(404, "Toplantı bulunamadı");
        if (m.iptal_zamani) throw new HttpError(409, "Toplantı zaten iptal edildi");
        if (m.baslangic <= new Date()) throw new HttpError(409, "Başlamış toplantı iptal edilemez");
        const ad = await adOf(db, me);
        const alicilar = await queryRows<{ employee_id: string }>(
          db,
          sql`SELECT employee_id FROM meeting_attendees WHERE meeting_id = ${m.id} AND yanit <> 'KATILMIYOR'`,
        );
        await db.transaction(async (tx) => {
          await tx.execute(sql`UPDATE meetings SET iptal_zamani = now() WHERE id = ${m.id}`);
          await removeFromCalendar(tx, m.id);
          await notifyMeeting(db, tx, alicilar.map((a) => a.employee_id), m, `toplanti:${m.id}:iptal`, "iptal", ad);
        });
        return loadMeeting(db, me, m.id);
      },
    );
  };
