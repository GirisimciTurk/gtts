/**
 * Dosya ve fotoğraf ekleri (CRM). Şartname v2 → Dosya ve fotoğraf ekleri; API → /attachments.
 *
 * Yükleme: içerik türü baytlardan tanınır (JPG, PNG, HEIC, PDF, DOCX, XLSX; en fazla 25 MB), ClamAV ile
 * taranır (zararlı dosya karantinaya alınır, indirilemez), SHA-256 özeti ham dosyadan hesaplanır, EXIF
 * çekim zamanı okunur ve dosya değiştirilemez depoya yazılır (kilit 1 yıl; uzatma zamanlanmış işte).
 * Kim ekler: görev → atanan ya da atayan; diğer kayıtlar → kaydın sahibi. Kim görür: RLS (0018).
 * Her indirme access_log'a, her yükleme ve geri çekme denetim kaydına yazılır.
 */
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { z } from "zod";
import exifr from "exifr";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import {
  Attachment,
  AttachmentListQuery,
  AttachmentParams,
  AttachmentUploadQuery,
  AttachmentsResponse,
  AttachmentVerifyResponse,
  AttachmentDestroyRequest,
  AttachmentDestruction,
  AttachmentDestructionsResponse,
  ErrorResponse,
} from "@gtts/api";
import { queryRows, withViewer, type Db } from "../db/client.js";
import { requireUser, type AuthUser, type UserAuthOptions } from "../auth/user-token.js";
import { HttpError } from "../http-error.js";
import { audit } from "../audit.js";
import type { ObjectStore } from "../attachments/store.js";
import type { Scanner } from "../attachments/scanner.js";
import { decode, encode, isImage, MAX_BYTES, sha256, sniff } from "../attachments/codec.js";
import { verificationPdf } from "../attachments/report.js";

export interface AttachmentDeps {
  store: ObjectStore;
  scanner: Scanner;
  /** Özel nitelikli (sağlık raporu) ekler için ayrı 32 baytlık anahtar; yoksa rapor eki yüklenemez. */
  specialKey: Buffer | null;
}

const errors = {
  400: ErrorResponse, 401: ErrorResponse, 403: ErrorResponse, 404: ErrorResponse, 409: ErrorResponse,
  410: ErrorResponse, 413: ErrorResponse, 415: ErrorResponse, 422: ErrorResponse, 503: ErrorResponse,
};
const security = [{ crmKullanici: [] }];
const RETAIN_MS = 365 * 24 * 3600 * 1000;
export const WITHDRAW_MS = 24 * 3600 * 1000;
const EXIF_WARN_MS = 24 * 3600 * 1000;

type RecordType = z.infer<typeof AttachmentUploadQuery>["kayit_turu"];

export interface Row {
  id: string;
  kayit_turu: RecordType;
  kayit_id: string;
  employee_id: string;
  yukleyen: string;
  kaynak: "CRM" | "AJAN" | "MOBIL" | null;
  dosya_adi: string;
  mime: string;
  boyut_bayt: string;
  sha256: string;
  depo_anahtari: string;
  yukleme_zamani: Date;
  cekim_zamani: Date | null;
  kilit_bitis: Date;
  ozel_nitelikli: boolean;
  durum: Attachment["durum"];
}

export const columns = sql`id, kayit_turu, kayit_id, employee_id, yukleyen, kaynak, dosya_adi, mime, boyut_bayt, sha256, depo_anahtari,
  yukleme_zamani, cekim_zamani, kilit_bitis, ozel_nitelikli, durum`;

export function toAttachment(r: Row, userId: string, now = new Date()): Attachment {
  return {
    id: r.id,
    kayit_turu: r.kayit_turu,
    kayit_id: r.kayit_id,
    dosya_adi: r.dosya_adi,
    mime: r.mime,
    boyut_bayt: Number(r.boyut_bayt),
    sha256: r.sha256,
    yukleyen: r.yukleyen,
    kaynak: r.kaynak,
    yukleme_zamani: r.yukleme_zamani.toISOString(),
    cekim_zamani: r.cekim_zamani?.toISOString() ?? null,
    cekim_farki_uyarisi: !!r.cekim_zamani && Math.abs(r.yukleme_zamani.getTime() - r.cekim_zamani.getTime()) > EXIF_WARN_MS,
    ozel_nitelikli: r.ozel_nitelikli,
    durum: r.durum,
    geri_cekilebilir: r.durum === "AKTIF" && r.yukleyen === userId && now.getTime() - r.yukleme_zamani.getTime() < WITHDRAW_MS,
  };
}

/** Kaydın sahibi (eklerin bağlı olduğu çalışan); kullanıcı bu kayda ek yükleyebilir mi denetlenir. */
export async function attachTarget(db: Db, userId: string, tur: RecordType, kayitId: string): Promise<string> {
  const one = async (q: ReturnType<typeof sql>) => (await queryRows<{ sahip: string; ek: boolean; ozel?: boolean }>(db, q))[0];
  let r: { sahip: string; ek: boolean; ozel?: boolean } | undefined;
  switch (tur) {
    case "GOREV":
      r = await one(sql`SELECT atanan_id AS sahip, (atanan_id = ${userId} OR olusturan_id = ${userId}) AS ek FROM tasks WHERE id = ${kayitId}`);
      break;
    case "GUNLUK_RAPOR":
      r = await one(sql`SELECT employee_id AS sahip, employee_id = ${userId} AS ek FROM daily_plans WHERE id = ${kayitId}`);
      break;
    case "SAHA":
      r = await one(sql`SELECT employee_id AS sahip, employee_id = ${userId} AS ek FROM field_days WHERE id = ${kayitId}`);
      break;
    case "DUZELTME":
      r = await one(sql`SELECT employee_id AS sahip, employee_id = ${userId} AS ek FROM corrections WHERE id = ${kayitId}`);
      break;
    case "IZIN":
    case "RAPOR":
      r = await one(sql`SELECT r.employee_id AS sahip, r.employee_id = ${userId} AS ek, t.ozel_nitelikli AS ozel
                        FROM leave_requests r JOIN leave_types t ON t.id = r.leave_type_id WHERE r.id = ${kayitId}`);
      if (r && r.ozel !== (tur === "RAPOR")) throw new HttpError(400, tur === "RAPOR" ? "Bu izin talebi bir rapor değil" : "Sağlık raporu eki RAPOR türüyle yüklenir");
      break;
  }
  if (!r) throw new HttpError(404, "Ekin bağlanacağı kayıt bulunamadı");
  if (!r.ek) throw new HttpError(403, "Bu kayda ek yükleme yetkin yok");
  return r.sahip;
}

async function exifTime(data: Buffer): Promise<Date | null> {
  try {
    const t = (await exifr.parse(data, { pick: ["DateTimeOriginal"] })) as { DateTimeOriginal?: Date } | undefined;
    return t?.DateTimeOriginal instanceof Date && !Number.isNaN(t.DateTimeOriginal.getTime()) ? t.DateTimeOriginal : null;
  } catch {
    return null;
  }
}

/** Dosyayı doğrular, tarar, depoya yazar ve kaydı açar (CRM ve ajan yüklemesi ortak). */
export async function storeAttachment(
  db: Db,
  deps: AttachmentDeps,
  o: {
    userId: string;
    tur: RecordType;
    kayitId: string;
    fileName: string;
    data: Buffer;
    kaynak: "CRM" | "AJAN" | "MOBIL";
    deviceId?: string | null;
    /** İstemcinin yeniden kodlamadan önce okuduğu çekim zamanı (dosyada EXIF kalmadıysa kullanılır). */
    cekimIstemci?: Date | null;
  },
): Promise<Row> {
  const sahip = await attachTarget(db, o.userId, o.tur, o.kayitId);
  const kind = sniff(o.data, o.fileName);
  if (!kind) throw new HttpError(415, "Desteklenmeyen dosya türü (JPG, PNG, HEIC, PDF, DOCX, XLSX)");
  const ozel = o.tur === "RAPOR";
  if (ozel && !deps.specialKey) throw new HttpError(503, "Bu tür ek şu an yüklenemiyor (sunucu ayarı eksik); sistem yöneticisine bildirilmeli");

  let scan;
  try {
    scan = await deps.scanner.scan(o.data);
  } catch {
    throw new HttpError(503, "Virüs taraması şu an yapılamıyor; dosya biraz sonra yeniden yüklenebilir");
  }
  const id = randomUUID();
  const now = new Date();
  const hash = sha256(o.data);
  const { body, suffix } = encode(o.data, kind, id, ozel ? deps.specialKey : null);
  const ym = `${now.getUTCFullYear()}/${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
  const key = `${scan.temiz ? "ekler" : "karantina"}/${ym}/${id}${suffix}`;
  const kilit = new Date(now.getTime() + RETAIN_MS);
  const cekim = isImage(kind) ? ((await exifTime(o.data)) ?? o.cekimIstemci ?? null) : null;
  await deps.store.put(key, body, kilit);

  const durum = scan.temiz ? "AKTIF" : "KARANTINA";
  await db.transaction(async (tx) => {
    await tx.execute(sql`
      INSERT INTO attachments (id, kayit_turu, kayit_id, employee_id, yukleyen, device_id, kaynak, dosya_adi, mime, boyut_bayt, sha256,
                               depo_anahtari, yukleme_zamani, cekim_zamani, kilit_bitis, ozel_nitelikli, durum)
      VALUES (${id}, ${o.tur}, ${o.kayitId}, ${sahip}, ${o.userId}, ${o.deviceId ?? null}, ${o.kaynak}, ${o.fileName.slice(0, 255)}, ${kind},
              ${o.data.length}, ${hash}, ${key}, ${now.toISOString()}, ${cekim?.toISOString() ?? null}, ${kilit.toISOString()}, ${ozel}, ${durum})`);
    await audit(tx, o.userId, scan.temiz ? "EK_YUKLE" : "EK_KARANTINA", `attachment:${id}`, {
      kayit_turu: o.tur,
      kayit_id: o.kayitId,
      sha256: hash,
      ...(scan.temiz ? {} : { imza: scan.imza }),
    });
  });
  if (!scan.temiz) throw new HttpError(422, "Dosyada zararlı içerik bulundu; dosya karantinaya alındı");
  const [row] = await queryRows<Row>(db, sql`SELECT ${columns} FROM attachments WHERE id = ${id}`);
  return row!;
}

export const attachmentRoutes = (db: Db, auth: UserAuthOptions | null, deps: AttachmentDeps | null): FastifyPluginAsyncZod =>
  async (app) => {
    app.addHook("preHandler", requireUser(db, auth));
    app.addHook("preHandler", async () => {
      if (!deps) throw new HttpError(503, "Ek deposu yapılandırılmamış");
    });

    const viewerOf = (u: AuthUser) => ({ employeeId: u.employeeId, ik: u.roller.has("IK") });
    /** Kullanıcının görebildiği ek (RLS); yoksa 404. */
    const visible = async (u: AuthUser, id: string): Promise<Row> => {
      const [row] = await withViewer(db, viewerOf(u), (v) => queryRows<Row>(v, sql`SELECT ${columns} FROM attachments WHERE id = ${id}`));
      if (!row) throw new HttpError(404, "Ek bulunamadı");
      return row;
    };

    app.post(
      "/attachments",
      {
        schema: {
          tags: ["ekler"],
          summary: "Dosya yükler (çok parçalı, `dosya` alanı)",
          description:
            "Desteklenen türler JPG, PNG, HEIC, PDF, DOCX, XLSX; dosya başına 25 MB. Tür içerikten tanınır. Dosya ClamAV ile taranır; " +
            "zararlıysa karantinaya alınır ve 422 döner. Fotoğraflarda GPS bilgisi yüklemeden önce istemcide silinmelidir.",
          security,
          consumes: ["multipart/form-data"],
          querystring: AttachmentUploadQuery,
          response: { 201: Attachment, ...errors },
        },
      },
      async (req, reply) => {
        const u = req.authUser!;
        if (!req.isMultipart()) throw new HttpError(400, "Dosya çok parçalı (multipart/form-data) gönderilmeli");
        const file = await req.file({ limits: { fileSize: MAX_BYTES, files: 1 } });
        if (!file) throw new HttpError(400, "Dosya bulunamadı (`dosya` alanı)");
        let data: Buffer;
        try {
          data = await file.toBuffer();
        } catch {
          throw new HttpError(413, "Dosya 25 MB'tan büyük olamaz");
        }
        const row = await storeAttachment(db, deps!, {
          userId: u.employeeId,
          tur: req.query.kayit_turu,
          kayitId: req.query.kayit_id,
          fileName: file.filename,
          data,
          kaynak: "CRM",
        });
        return reply.code(201).send(toAttachment(row, u.employeeId));
      },
    );

    app.get(
      "/attachments",
      {
        schema: {
          tags: ["ekler"],
          summary: "Bir kaydın ekleri (görülebilenler)",
          security,
          querystring: AttachmentListQuery,
          response: { 200: AttachmentsResponse, ...errors },
        },
      },
      async (req) => {
        const u = req.authUser!;
        const rows = await withViewer(db, viewerOf(u), (v) =>
          queryRows<Row>(
            v,
            sql`SELECT ${columns} FROM attachments WHERE kayit_turu = ${req.query.kayit_turu} AND kayit_id = ${req.query.kayit_id}
                ORDER BY yukleme_zamani`,
          ),
        );
        return { ekler: rows.map((r) => toAttachment(r, u.employeeId)) };
      },
    );

    app.get(
      "/attachments/:id",
      {
        schema: {
          tags: ["ekler"],
          summary: "Eki indirir (her erişim access_log'a yazılır)",
          security,
          params: AttachmentParams,
          response: { 200: z.any(), ...errors },
        },
      },
      async (req, reply) => {
        const u = req.authUser!;
        const row = await visible(u, req.params.id);
        if (row.durum === "KARANTINA") throw new HttpError(410, "Ek karantinada; indirilemez");
        if (row.durum === "GERI_CEKILDI") throw new HttpError(410, "Ek yükleyen tarafından geri çekildi");
        const data = decode(await deps!.store.get(row.depo_anahtari), row.depo_anahtari, row.id, deps!.specialKey);
        await db.execute(sql`
          INSERT INTO access_log (goruntuleyen, hedef_employee, kapsam) VALUES (${u.employeeId}, ${row.employee_id}, ${`EK:${row.id}`})`);
        const ascii = row.dosya_adi.replace(/[^\x20-\x7e]/g, "_").replace(/"/g, "");
        return reply
          .header("content-type", row.mime)
          .header("content-disposition", `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(row.dosya_adi)}`)
          .header("x-content-type-options", "nosniff")
          .header("x-gtts-sha256", row.sha256)
          .send(data);
      },
    );

    const KAPSAM: Record<string, string> = { EK: "İndirme", EK_DOGRULAMA: "Doğrulama" };
    /** Dosyayı depodan okuyup özeti yeniden hesaplar; doğrulama da erişim kaydına yazılır. */
    const verify = async (u: AuthUser, id: string) => {
      const row = await visible(u, id);
      const data = decode(await deps!.store.get(row.depo_anahtari), row.depo_anahtari, row.id, deps!.specialKey);
      await db.execute(sql`
        INSERT INTO access_log (goruntuleyen, hedef_employee, kapsam) VALUES (${u.employeeId}, ${row.employee_id}, ${`EK_DOGRULAMA:${row.id}`})`);
      const [kisiler] = await queryRows<{ yukleyen: string | null; olusturan: string | null }>(
        db,
        sql`SELECT (SELECT ad_soyad FROM employees WHERE id = ${row.yukleyen}) AS yukleyen,
                   (SELECT ad_soyad FROM employees WHERE id = ${u.employeeId}) AS olusturan`,
      );
      const erisimler = await queryRows<{ ad_soyad: string | null; kapsam: string; zaman: Date }>(
        db,
        sql`SELECT e.ad_soyad, a.kapsam, a.zaman FROM access_log a LEFT JOIN employees e ON e.id = a.goruntuleyen
            WHERE a.kapsam IN (${`EK:${row.id}`}, ${`EK_DOGRULAMA:${row.id}`}) ORDER BY a.zaman`,
      );
      return { row, hesaplanan: sha256(data), kisiler, erisimler };
    };

    app.get(
      "/attachments/:id/verify",
      {
        schema: {
          tags: ["ekler"],
          summary: "Özet doğrulaması: dosyayı depodan okuyup SHA-256'yı yeniden hesaplar",
          security,
          params: AttachmentParams,
          response: { 200: AttachmentVerifyResponse, ...errors },
        },
      },
      async (req) => {
        const { row, hesaplanan, kisiler, erisimler } = await verify(req.authUser!, req.params.id);
        return {
          id: row.id,
          dosya_adi: row.dosya_adi,
          sha256_kayitli: row.sha256,
          sha256_hesaplanan: hesaplanan,
          eslesiyor: hesaplanan === row.sha256,
          yukleyen: { employee_id: row.yukleyen, ad_soyad: kisiler?.yukleyen ?? null },
          yukleme_zamani: row.yukleme_zamani.toISOString(),
          kilit_bitis: row.kilit_bitis.toISOString(),
          erisimler: erisimler.map((e) => ({
            goruntuleyen: e.ad_soyad,
            kapsam: KAPSAM[e.kapsam.split(":")[0]!] ?? e.kapsam,
            zaman: e.zaman.toISOString(),
          })),
        };
      },
    );

    app.get(
      "/attachments/:id/verify.pdf",
      {
        schema: {
          tags: ["ekler"],
          summary: "Doğrulama raporu (PDF): dosya adı, özetler, yükleyen, yükleme zamanı, erişim geçmişi",
          security,
          params: AttachmentParams,
          response: { 200: z.any(), ...errors },
        },
      },
      async (req, reply) => {
        const u = req.authUser!;
        const { row, hesaplanan, kisiler, erisimler } = await verify(u, req.params.id);
        const pdf = await verificationPdf(
          {
            id: row.id,
            dosya_adi: row.dosya_adi,
            kayit_turu: row.kayit_turu,
            mime: row.mime,
            boyut_bayt: Number(row.boyut_bayt),
            sha256_kayitli: row.sha256,
            sha256_hesaplanan: hesaplanan,
            eslesiyor: hesaplanan === row.sha256,
            yukleyen: kisiler?.yukleyen ?? row.yukleyen,
            kaynak: row.kaynak,
            yukleme_zamani: row.yukleme_zamani,
            cekim_zamani: row.cekim_zamani,
            kilit_bitis: row.kilit_bitis,
            durum: row.durum,
            olusturan: kisiler?.olusturan ?? u.employeeId,
            olusturma_zamani: new Date(),
            erisimler: erisimler.map((e) => ({ kim: e.ad_soyad ?? "—", tur: KAPSAM[e.kapsam.split(":")[0]!] ?? e.kapsam, zaman: e.zaman })),
          },
          u.saatDilimi,
        );
        return reply
          .header("content-type", "application/pdf")
          .header("content-disposition", `attachment; filename="dogrulama-${row.id}.pdf"`)
          .send(Buffer.from(pdf));
      },
    );

    app.post(
      "/attachments/:id/withdraw",
      {
        schema: {
          tags: ["ekler"],
          summary: "Yükleyenin 24 saat içinde geri çekmesi (dosya silinmez, gizlenir)",
          security,
          params: AttachmentParams,
          response: { 200: Attachment, ...errors },
        },
      },
      async (req) => {
        const u = req.authUser!;
        const row = await visible(u, req.params.id);
        if (row.yukleyen !== u.employeeId) throw new HttpError(403, "Eki yalnızca yükleyen geri çekebilir");
        if (row.durum !== "AKTIF") throw new HttpError(409, "Ek zaten geri çekilmiş ya da karantinada");
        if (Date.now() - row.yukleme_zamani.getTime() >= WITHDRAW_MS) throw new HttpError(409, "Geri çekme süresi (24 saat) doldu");
        await db.transaction(async (tx) => {
          await tx.execute(sql`UPDATE attachments SET durum = 'GERI_CEKILDI', geri_cekme_zamani = now() WHERE id = ${row.id} AND durum = 'AKTIF'`);
          await audit(tx, u.employeeId, "EK_GERI_CEK", `attachment:${row.id}`, {});
        });
        return toAttachment({ ...row, durum: "GERI_CEKILDI" }, u.employeeId);
      },
    );

    // ───────────── Kalıcı silme (İK onayı; silme ayrı imha hesabıyla) ─────────────

    interface DestructionRow {
      id: string; attachment_id: string; dosya_adi: string; talep_eden: string; gerekce: string; onay_zamani: Date;
      durum: "ONAYLANDI" | "TAMAMLANDI"; imha_zamani: Date | null; tutanak: Record<string, unknown> | null;
    }
    const toDestruction = (r: DestructionRow) => ({
      ...r,
      onay_zamani: r.onay_zamani.toISOString(),
      imha_zamani: r.imha_zamani?.toISOString() ?? null,
    });
    const destructionSelect = sql`
      SELECT d.id, d.attachment_id, a.dosya_adi, d.talep_eden, d.gerekce, d.onay_zamani, d.durum, d.imha_zamani, d.tutanak
      FROM attachment_destructions d JOIN attachments a ON a.id = d.attachment_id`;
    const requireHr = (u: AuthUser) => {
      if (!u.roller.has("IK")) throw new HttpError(403, "Kalıcı silme yalnızca İK onayıyla yapılır");
    };

    app.post(
      "/attachments/:id/destroy",
      {
        schema: {
          tags: ["ekler"],
          summary: "Kalıcı silme emri (İK onayı, gerekçeli)",
          description:
            "Yanlışlıkla yüklenen kişisel dosya için. Uygulama dosyayı silmez: ayrı imha hesabıyla çalışan araç " +
            "(attachment-destroy) bütün sürümleri siler ve imha tutanağını üretir.",
          security,
          params: AttachmentParams,
          body: AttachmentDestroyRequest,
          response: { 201: AttachmentDestruction, ...errors },
        },
      },
      async (req, reply) => {
        const u = req.authUser!;
        requireHr(u);
        const [a] = await queryRows<{ id: string; durum: string }>(db, sql`SELECT id, durum FROM attachments WHERE id = ${req.params.id}`);
        if (!a) throw new HttpError(404, "Ek bulunamadı");
        if (a.durum === "IMHA") throw new HttpError(409, "Ek zaten imha edildi");
        const id = randomUUID();
        await db.transaction(async (tx) => {
          const res = await tx.execute(sql`
            INSERT INTO attachment_destructions (id, attachment_id, talep_eden, gerekce)
            VALUES (${id}, ${a.id}, ${u.employeeId}, ${req.body.gerekce})
            ON CONFLICT (attachment_id) DO NOTHING`);
          if (!res.rowCount) throw new HttpError(409, "Bu ek için zaten bir imha emri var");
          await audit(tx, u.employeeId, "EK_IMHA_ONAY", `attachment:${a.id}`, { gerekce: req.body.gerekce });
        });
        const [row] = await queryRows<DestructionRow>(db, sql`${destructionSelect} WHERE d.id = ${id}`);
        return reply.code(201).send(toDestruction(row!));
      },
    );

    app.get(
      "/attachment-destructions",
      {
        schema: {
          tags: ["ekler"],
          summary: "İmha emirleri ve tutanakları (İK)",
          security,
          response: { 200: AttachmentDestructionsResponse, ...errors },
        },
      },
      async (req) => {
        requireHr(req.authUser!);
        const rows = await queryRows<DestructionRow>(db, sql`${destructionSelect} ORDER BY d.onay_zamani DESC LIMIT 500`);
        return { imhalar: rows.map(toDestruction) };
      },
    );
  };
