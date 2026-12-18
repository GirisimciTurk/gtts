/**
 * Ajanın çalışan girdileri: mola penceresi, zamanlayıcı, toplantı ve katılımcı önerileri, görevler.
 * Şartname v2 → API → Ajan. Bunlar ham olay değil, çalışanın kendi seçimleridir; ayrı tablolara
 * yazılır ve ilgili günü yeniden hesaplama kuyruğuna ekler. Her girdi istemcinin ürettiği bir
 * kimlik taşır; ağ kesintisinde tekrar gönderilirse çift kayıt oluşmaz.
 *
 * Mola penceresi yalnızca son 48 saatteki ve kapatılmamış günlerdeki aralıkları sınıflandırır; daha
 * eskisi düzeltme talebiyle değişir.
 */
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import {
  AgentTask,
  AgentTaskCreate,
  AgentTasksResponse,
  ClassifyRequest,
  ErrorResponse,
  InputAck,
  MeetingRequest,
  MeetingResponse,
  MeetingSuggestionDecision,
  MeetingSuggestionsResponse,
  OpenMeetingResponse,
  OwnTaskParams,
  OwnTaskUpdate,
  PeopleResponse,
  SuggestionParams,
  TimerRequest,
} from "@gtts/api";
import { queryRows, type Db } from "../db/client.js";
import { requireDevice, type AgentAuthOptions } from "../auth/agent-auth.js";
import { enqueueDays } from "../compute/queue.js";
import { businessDayOf } from "../compute/tz.js";
import { OPEN_MEETING_MAX_MS } from "../compute/meetings.js";
import { loadEmployee } from "../compute/recompute.js";
import { CLASSIFY_MAP, taskQuery, toTask, type TaskRow } from "../agent/shared.js";
import { defaultLinkedProject, linkedProjectOf } from "../task-sync.js";
import { updateOwnTask } from "../daily-work.js";

/** Cihaz saatinin ileride olabileceği pay (saat sapması 2 dk'ya kadar normal sayılır). */
const FUTURE_TOLERANCE_MS = 5 * 60 * 1000;
const MAX_CLASSIFY_MS = 24 * 60 * 60 * 1000;
/** Mola penceresinin sınıflandırabileceği en eski aralık sonu. */
const CLASSIFY_MAX_AGE_MS = 48 * 60 * 60 * 1000;



const errors = { 400: ErrorResponse, 401: ErrorResponse, 403: ErrorResponse, 404: ErrorResponse, 409: ErrorResponse, 503: ErrorResponse };
const security = [{ cihazSertifikasi: [], ajanToken: [] }];

interface MeetingRow {
  id: string;
  baslangic: Date;
  bitis: Date | null;
}

const iso = (d: Date | null) => d?.toISOString() ?? null;

export const agentInputRoutes = (db: Db, auth: AgentAuthOptions | null): FastifyPluginAsyncZod =>
  async (app) => {
    app.addHook("preHandler", requireDevice(db, auth));

    // ───────────── Mola penceresi ─────────────
    app.post(
      "/agent/classify",
      {
        schema: {
          tags: ["ajan"],
          summary: "Boşta kalma ya da kilit aralığını sınıflandırır (mola penceresi)",
          description:
            "Aralık son 48 saat içinde bitmeli (400) ve akşam raporuyla kapatılmış bir güne düşmemeli (409); " +
            "daha eskisi düzeltme talebiyle değişir. Aynı kimlikle tekrar gönderim kaydedildi: false döner.",
          security,
          body: ClassifyRequest,
          response: { 200: InputAck, ...errors },
        },
      },
      async (req, reply) => {
        const device = req.authDevice!;
        const baslangic = new Date(req.body.baslangic);
        const bitis = new Date(req.body.bitis);
        if (bitis <= baslangic) return reply.code(400).send({ hata: "Bitiş başlangıçtan sonra olmalı" });
        if (bitis.getTime() > Date.now() + FUTURE_TOLERANCE_MS) return reply.code(400).send({ hata: "Gelecek bir aralık sınıflandırılamaz" });
        if (bitis.getTime() - baslangic.getTime() > MAX_CLASSIFY_MS) return reply.code(400).send({ hata: "Aralık 24 saatten uzun olamaz" });
        // Ağ kesintisinden sonra tekrar gönderilen seçim, sınırlar sonradan aşılmış olsa da reddedilmez.
        const [prev] = await queryRows<{ id: string }>(db, sql`SELECT id FROM classifications WHERE event_uuid = ${req.body.event_uuid}`);
        if (prev) return { kaydedildi: false };
        if (bitis.getTime() < Date.now() - CLASSIFY_MAX_AGE_MS) {
          return reply.code(400).send({ hata: "Yalnızca son 48 saatteki aralıklar sınıflandırılabilir; daha eskisi için düzeltme talebi gerekir" });
        }
        const [emp] = await queryRows<{ saat_dilimi: string }>(db, sql`SELECT saat_dilimi FROM employees WHERE id = ${device.employeeId}`);
        const gunler = [...new Set([baslangic, new Date(bitis.getTime() - 1)].map((t) => businessDayOf(t, emp!.saat_dilimi)))];
        const [kapali] = await queryRows<{ id: string }>(
          db,
          sql`SELECT id FROM daily_plans WHERE employee_id = ${device.employeeId} AND is_gunu = ANY(${sql.param(gunler)}::date[]) AND onaylandi`,
        );
        if (kapali) return reply.code(409).send({ hata: "Gün kapatıldı; değişiklik için düzeltme talebi gerekir" });

        const { kategori, altTur } = CLASSIFY_MAP[req.body.secim];
        const inserted = await db.transaction(async (tx) => {
          const res = await tx.execute(sql`
            INSERT INTO classifications (employee_id, device_id, event_uuid, aralik, kategori, alt_tur, not_metni, kaynak)
            VALUES (${device.employeeId}, ${device.id}, ${req.body.event_uuid},
                    tstzrange(${baslangic.toISOString()}, ${bitis.toISOString()}), ${kategori}, ${altTur},
                    ${req.body.not_metni ?? null}, 'MOLA_PENCERESI')
            ON CONFLICT (event_uuid) DO NOTHING`);
          if (!res.rowCount) return false;
          await enqueueDays(tx, device.employeeId, [baslangic, new Date(bitis.getTime() - 1)]);
          return true;
        });
        return { kaydedildi: inserted };
      },
    );

    // ───────────── Görev zamanlayıcısı ─────────────
    app.put(
      "/agent/timer",
      {
        schema: {
          tags: ["ajan"],
          summary: "Aktif görevi ayarlar ya da durdurur (task_id: null)",
          security,
          body: TimerRequest,
          response: { 200: InputAck, ...errors },
        },
      },
      async (req, reply) => {
        const device = req.authDevice!;
        const zaman = new Date(req.body.cihaz_zamani);
        if (zaman.getTime() > Date.now() + FUTURE_TOLERANCE_MS) return reply.code(400).send({ hata: "Zaman gelecekte olamaz" });
        if (req.body.task_id) {
          const [task] = await queryRows<{ id: string }>(
            db,
            sql`SELECT id FROM tasks WHERE id = ${req.body.task_id} AND atanan_id = ${device.employeeId} AND durum = 'ACIK'`,
          );
          if (!task) return reply.code(400).send({ hata: "Görev size atanmış açık bir görev değil" });
        }
        const inserted = await db.transaction(async (tx) => {
          const res = await tx.execute(sql`
            INSERT INTO timer_events (employee_id, device_id, event_uuid, task_id, cihaz_zamani)
            VALUES (${device.employeeId}, ${device.id}, ${req.body.event_uuid}, ${req.body.task_id}, ${zaman.toISOString()})
            ON CONFLICT (event_uuid) DO NOTHING`);
          if (!res.rowCount) return false;
          await enqueueDays(tx, device.employeeId, [zaman]);
          return true;
        });
        return { kaydedildi: inserted };
      },
    );

    // ───────────── Toplantı ─────────────
    app.post(
      "/agent/meeting",
      {
        schema: {
          tags: ["ajan"],
          summary: "Toplantıya giriyorum / Toplantı bitti; katılımcılara öneri gönderir",
          description: "Bitirilmeyen toplantı başlangıcından 2 saat sonra bitmiş sayılır.",
          security,
          body: MeetingRequest,
          response: { 200: MeetingResponse, ...errors },
        },
      },
      async (req, reply) => {
        const device = req.authDevice!;
        const me = device.employeeId;
        const body = req.body;
        const zaman = new Date(body.zaman);
        if (zaman.getTime() > Date.now() + FUTURE_TOLERANCE_MS) return reply.code(400).send({ hata: "Zaman gelecekte olamaz" });

        if (body.islem === "BASLAT") {
          if (body.proje_id) {
            const [p] = await queryRows<{ id: string }>(db, sql`SELECT id FROM projects WHERE id = ${body.proje_id} AND aktif`);
            if (!p) return reply.code(400).send({ hata: "Proje bulunamadı" });
          }
          const result = await db.transaction(async (tx) => {
            const created = await tx.execute(sql`
              INSERT INTO calendar_events (id, employee_id, harici_id, kaynak, baslangic, bitis, olusturan, proje_id, crm_musteri_id)
              VALUES (${body.toplanti_id}, ${me}, ${body.toplanti_id}, 'ajan', ${zaman.toISOString()}, NULL, ${me},
                      ${body.proje_id ?? null}, ${body.crm_musteri_id ?? null})
              ON CONFLICT (id) DO NOTHING`);
            if (!created.rowCount) return { oneri: 0, yeni: false };
            const invites = await tx.execute(sql`
              INSERT INTO meeting_invites (id, calendar_event_id, employee_id)
              SELECT gen_random_uuid(), ${body.toplanti_id}, e.id FROM employees e
              WHERE e.id = ANY(${sql.param(body.katilimcilar)}::uuid[]) AND e.aktif AND e.id <> ${me}
              ON CONFLICT DO NOTHING`);
            await enqueueDays(tx, me, [zaman]);
            return { oneri: invites.rowCount ?? 0, yeni: true };
          });
          const [m] = await queryRows<MeetingRow>(
            db,
            sql`SELECT id, baslangic, bitis FROM calendar_events WHERE id = ${body.toplanti_id} AND employee_id = ${me}`,
          );
          if (!m) return reply.code(409).send({ hata: "Bu toplantı kimliği başka bir kayıtta kullanılmış" });
          return { toplanti_id: m.id, baslangic: m.baslangic.toISOString(), bitis: iso(m.bitis), oneri_gonderilen: result.oneri };
        }

        // BITIR: düzenleyenin kaydı ve kabul edilmiş katılımcı kayıtları birlikte biter. Katılımcı kayıtlarını yalnızca
        // düzenleyen bitirir: başkasının toplantı kimliğiyle gelen istek hiçbir kaydı değiştirmez (404).
        const ended = await db.transaction(async (tx) => {
          const rows = await tx.execute(sql`
            UPDATE calendar_events SET bitis = ${zaman.toISOString()}
            WHERE (id = ${body.toplanti_id} AND employee_id = ${me}
                   OR kaynak_toplanti = ${body.toplanti_id}
                      AND EXISTS (SELECT 1 FROM calendar_events d WHERE d.id = ${body.toplanti_id} AND d.employee_id = ${me}))
              AND bitis IS NULL AND baslangic < ${zaman.toISOString()}
            RETURNING employee_id`);
          for (const r of rows.rows as { employee_id: string }[]) await enqueueDays(tx, r.employee_id, [zaman]);
          return rows.rowCount ?? 0;
        });
        const [m] = await queryRows<MeetingRow>(
          db,
          sql`SELECT id, baslangic, bitis FROM calendar_events WHERE id = ${body.toplanti_id} AND employee_id = ${me}`,
        );
        if (!m) return reply.code(404).send({ hata: "Toplantı bulunamadı" });
        if (!ended && !m.bitis) return reply.code(400).send({ hata: "Bitiş başlangıçtan sonra olmalı" });
        return { toplanti_id: m.id, baslangic: m.baslangic.toISOString(), bitis: iso(m.bitis), oneri_gonderilen: 0 };
      },
    );

    app.get(
      "/agent/meeting",
      {
        schema: {
          tags: ["ajan"],
          summary: "Açık toplantım: \"Toplantıya giriyorum\" ile açılıp henüz bitirilmemiş toplantı",
          description:
            "Masaüstü yeniden açılınca \"Toplantı bitti\" düğmesini gösterebilsin diye. Bitirilmeyen toplantı başlangıcından " +
            "2 saat sonra bitmiş sayılır; o zaman toplanti null döner. Katılımcı olarak kabul edilen toplantılar sayılmaz.",
          security,
          response: { 200: OpenMeetingResponse, ...errors },
        },
      },
      async (req) => {
        const me = req.authDevice!.employeeId;
        const now = Date.now();
        const [m] = await queryRows<{ id: string; baslangic: Date; katilimci_sayisi: number }>(
          db,
          sql`SELECT c.id, c.baslangic,
                     (SELECT count(*)::int FROM meeting_invites i WHERE i.calendar_event_id = c.id AND i.durum <> 'RED') AS katilimci_sayisi
              FROM calendar_events c
              WHERE c.employee_id = ${me} AND c.kaynak = 'ajan' AND c.kaynak_toplanti IS NULL AND c.bitis IS NULL
                AND c.baslangic > ${new Date(now - OPEN_MEETING_MAX_MS).toISOString()}
                AND c.baslangic <= ${new Date(now + FUTURE_TOLERANCE_MS).toISOString()}
              ORDER BY c.baslangic DESC, c.id LIMIT 1`,
        );
        return { toplanti: m ? { id: m.id, baslangic: m.baslangic.toISOString(), katilimci_sayisi: m.katilimci_sayisi } : null };
      },
    );

    app.get(
      "/agent/meeting/suggestions",
      {
        schema: {
          tags: ["ajan"],
          summary: "Bu çalışanı katılımcı olarak ekleyen toplantılar (son 7 gün, karar bekleyen)",
          security,
          response: { 200: MeetingSuggestionsResponse, ...errors },
        },
      },
      async (req) => {
        const rows = await queryRows<{ oneri_id: string; toplanti_id: string; baslangic: Date; bitis: Date | null; duzenleyen_id: string; ad_soyad: string | null }>(
          db,
          sql`SELECT i.id AS oneri_id, c.id AS toplanti_id, c.baslangic, c.bitis, c.employee_id AS duzenleyen_id, e.ad_soyad
              FROM meeting_invites i
              JOIN calendar_events c ON c.id = i.calendar_event_id
              JOIN employees e ON e.id = c.employee_id
              WHERE i.employee_id = ${req.authDevice!.employeeId} AND i.durum = 'ONERILDI'
                AND c.baslangic > now() - interval '7 days'
              ORDER BY c.baslangic`,
        );
        return {
          oneriler: rows.map((r) => ({
            oneri_id: r.oneri_id,
            toplanti_id: r.toplanti_id,
            baslangic: r.baslangic.toISOString(),
            bitis: iso(r.bitis),
            duzenleyen: { employee_id: r.duzenleyen_id, ad_soyad: r.ad_soyad },
          })),
        };
      },
    );

    app.post(
      "/agent/meeting/suggestions/:id",
      {
        schema: {
          tags: ["ajan"],
          summary: "Toplantı önerisini kabul eder (kendi kaydına işlenir) ya da reddeder",
          security,
          params: SuggestionParams,
          body: MeetingSuggestionDecision,
          response: { 200: InputAck, ...errors },
        },
      },
      async (req, reply) => {
        const me = req.authDevice!.employeeId;
        const done = await db.transaction(async (tx) => {
          const res = await tx.execute(sql`
            UPDATE meeting_invites SET durum = ${req.body.karar}, karar_zamani = now()
            WHERE id = ${req.params.id} AND employee_id = ${me} AND durum = 'ONERILDI'
            RETURNING calendar_event_id`);
          const row = res.rows[0] as { calendar_event_id: string } | undefined;
          if (!row) return false;
          if (req.body.karar === "KABUL") {
            const copy = await tx.execute(sql`
              INSERT INTO calendar_events (id, employee_id, harici_id, kaynak, baslangic, bitis, olusturan, kaynak_toplanti, proje_id, crm_musteri_id)
              SELECT ${randomUUID()}, ${me}, c.id::text, 'ajan', c.baslangic, c.bitis, c.employee_id, c.id, c.proje_id, c.crm_musteri_id
              FROM calendar_events c WHERE c.id = ${row.calendar_event_id}
              ON CONFLICT (employee_id, kaynak, harici_id) DO NOTHING
              RETURNING baslangic`);
            const start = (copy.rows[0] as { baslangic: string } | undefined)?.baslangic;
            if (start) await enqueueDays(tx, me, [new Date(start)]);
          }
          return true;
        });
        if (!done) return reply.code(404).send({ hata: "Karar bekleyen öneri bulunamadı" });
        return { kaydedildi: true };
      },
    );

    app.get(
      "/agent/people",
      {
        schema: {
          tags: ["ajan"],
          summary: "Toplantı katılımcısı seçmek için aktif çalışanlar (yalnızca ad ve e-posta)",
          security,
          response: { 200: PeopleResponse, ...errors },
        },
      },
      async (req) => {
        const kisiler = await queryRows<{ employee_id: string; ad_soyad: string | null; eposta: string | null }>(
          db,
          sql`SELECT id AS employee_id, ad_soyad, eposta FROM employees
              WHERE aktif AND id <> ${req.authDevice!.employeeId}
              ORDER BY ad_soyad NULLS LAST, eposta`,
        );
        return { kisiler };
      },
    );

    // ───────────── Görevler ─────────────
    app.get(
      "/agent/tasks",
      {
        schema: {
          tags: ["ajan"],
          summary: "Kişiye atanmış açık görevler (yöneticinin atadıkları en üstte)",
          security,
          response: { 200: AgentTasksResponse, ...errors },
        },
      },
      async (req) => {
        const me = req.authDevice!.employeeId;
        const rows = await queryRows<TaskRow>(
          db,
          sql`${taskQuery(sql`t.atanan_id = ${me} AND t.durum = 'ACIK'`)}
              ORDER BY (t.olusturan_id <> t.atanan_id) DESC, t.olusturma_zamani DESC`,
        );
        return { gorevler: rows.map(toTask) };
      },
    );

    app.post(
      "/agent/tasks",
      {
        schema: {
          tags: ["ajan"],
          summary: "Çalışan kendine görev açar (yalnızca başlık yeterli)",
          security,
          body: AgentTaskCreate,
          response: { 200: AgentTask, 201: AgentTask, ...errors },
        },
      },
      async (req, reply) => {
        const device = req.authDevice!;
        const me = device.employeeId;
        const body = req.body;
        if (body.proje_id) {
          // Proje, çalışanın bugünkü ekibinin listesinden seçilir (listeyi ekip lideri yönetir).
          const [emp] = await queryRows<{ saat_dilimi: string }>(db, sql`SELECT saat_dilimi FROM employees WHERE id = ${me}`);
          const bugun = businessDayOf(new Date(), emp!.saat_dilimi);
          const [p] = await queryRows<{ id: string }>(
            db,
            sql`SELECT p.id FROM projects p
                WHERE p.id = ${body.proje_id} AND p.aktif AND (${linkedProjectOf(me)} OR EXISTS (
                  SELECT 1 FROM unit_memberships m WHERE m.unit_id = p.unit_id AND m.employee_id = ${me}
                    AND m.baslangic <= ${bugun}::date AND (m.bitis IS NULL OR m.bitis > ${bugun}::date)))`,
          );
          if (!p) return reply.code(400).send({ hata: "Proje ekibinizin proje listesinde değil" });
        }
        // No project chosen: the verimx7 project the person last planned a synced task of, if any.
        const proje = body.proje_id ?? (await defaultLinkedProject(db, me));
        const created = await db.execute(sql`
          INSERT INTO tasks (id, atanan_id, olusturan_id, baslik, proje_id, crm_musteri_id, is_turu)
          VALUES (${body.id}, ${me}, ${me}, ${body.baslik}, ${proje}, ${body.crm_musteri_id ?? null}, ${body.is_turu ?? null})
          ON CONFLICT (id) DO NOTHING`);
        const [task] = await queryRows<TaskRow>(db, taskQuery(sql`t.id = ${body.id} AND t.atanan_id = ${me}`));
        if (!task) return reply.code(409).send({ hata: "Bu görev kimliği başka bir kayıtta kullanılmış" });
        return reply.code(created.rowCount ? 201 : 200).send(toTask(task));
      },
    );

    app.patch(
      "/agent/tasks/:id",
      {
        schema: {
          tags: ["ajan"],
          summary: "Kendi açtığı görevi yeniden adlandırır ya da iptal eder",
          description:
            "Yöneticinin atadığı görev değiştirilemez (403); tamamlanmış görev iptal edilemez (409). İptal edilen görev açık " +
            "listelerden ve bugünün planından kalkar (yapıldı işaretlenmişse kalır); zamanlayıcı bu görevde çalışıyorsa durur.",
          security,
          params: OwnTaskParams,
          body: OwnTaskUpdate,
          response: { 200: AgentTask, ...errors },
        },
      },
      async (req) => {
        const device = req.authDevice!;
        const emp = (await loadEmployee(db, device.employeeId))!;
        return updateOwnTask(db, emp, req.params.id, req.body, new Date(), device.id);
      },
    );
  };
