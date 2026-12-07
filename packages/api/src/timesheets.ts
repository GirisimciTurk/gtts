import { z } from "zod";
import { TIMESHEET_DECISIONS } from "./agent-app.js";

/**
 * GET /timesheets?ay=2026-11[&ekip=<crm_birim_id>] — aylık puantaj kararları (CRM; İK herkesi, yönetici
 * zinciri yönettiklerini görür). Çalışan ay bitince puantajını masaüstünden onaylar ya da itiraz eder.
 * Karar onaylanan puantajın özetine bağlıdır; sonradan değişen puantajı çalışan masaüstünde "değişti"
 * olarak görür ve yeniden karar verir.
 */
export const TimesheetsQuery = z.object({
  ay: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, "YYYY-AA"),
  ekip: z.string().min(1).max(100).optional(),
});

export const TimesheetRow = z.object({
  calisan: z.object({ employee_id: z.uuid(), crm_personel_id: z.string(), ad_soyad: z.string().nullable() }),
  /** Son karar; karar yoksa null (onay bekliyor). */
  karar: z.enum(TIMESHEET_DECISIONS).nullable(),
  zaman: z.iso.datetime({ offset: true }).nullable(),
  itiraz: z.string().nullable(),
  /** Onaylanan puantajın özeti (SHA-256). */
  ozet: z.string().nullable(),
});

export const TimesheetsResponse = z.object({
  ay: z.string(),
  kisiler: z.array(TimesheetRow),
});
