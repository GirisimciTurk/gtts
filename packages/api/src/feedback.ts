import { z } from "zod";

const Timestamp = z.iso.datetime({ offset: true });

/** Sorunun bildirildiği yer: masaüstü uygulaması (ajan tanılama ekler) ya da panel (tarayıcı bilgisi). */
export const ISSUE_SOURCES = ["MASAUSTU", "PANEL"] as const;

/**
 * POST /agent/feedback ve POST /me/feedback. `tanilama`: masaüstünde ajanın eklediği sürüm, işletim
 * sistemi, bağlantı ve son uyarılar; panelde tarayıcı, ekran boyutu ve sayfa. En fazla 60 KB.
 */
export const IssueReportRequest = z.object({
  aciklama: z.string().trim().min(3).max(4000),
  tanilama: z.record(z.string(), z.unknown()).optional(),
});
export type IssueReportRequest = z.infer<typeof IssueReportRequest>;

export const IssueReportCreated = z.object({ id: z.uuid() });

/** GET /admin/feedback satırı. */
export const AdminIssueReport = z.object({
  id: z.uuid(),
  kisi: z.object({ employee_id: z.uuid(), crm_personel_id: z.string(), ad_soyad: z.string().nullable() }),
  cihaz: z
    .object({
      id: z.uuid(),
      cihaz_adi: z.string().nullable(),
      platform: z.enum(["windows", "macos", "linux"]),
      ajan_surumu: z.string().nullable(),
    })
    .nullable(),
  kaynak: z.enum(ISSUE_SOURCES),
  aciklama: z.string(),
  tanilama: z.record(z.string(), z.unknown()),
  olusturma: Timestamp,
  kapanis: z.object({ zaman: Timestamp, kapatan: z.string().nullable(), not: z.string().nullable() }).nullable(),
});
export const AdminIssueReportsQuery = z.object({ durum: z.enum(["ACIK", "HEPSI"]).default("ACIK") });
export const AdminIssueReportsResponse = z.object({
  bildirimler: z.array(AdminIssueReport),
  /** Kapanmamış bildirim sayısı (filtreden bağımsız). */
  acik_sayisi: z.number().int().nonnegative(),
});
export const AdminIssueCloseRequest = z.object({ not: z.string().trim().max(2000).optional() });
export const IssueIdParams = z.object({ id: z.uuid() });
