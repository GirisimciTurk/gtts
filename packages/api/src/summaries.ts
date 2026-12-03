import { z } from "zod";
import { Person } from "./approvals.js";
import { BusinessDate, DaySummary, DayStatus, TimelineEntry } from "./crm.js";

/**
 * Günlük özetler ve dakika düzeyinde zaman çizelgesi (CRM). Şartname v2 → Organizasyon hiyerarşisi →
 * Kim neyi görür.
 */

const Timestamp = z.iso.datetime({ offset: true });

/**
 * Satırın görünümü, isteyenin o kişiyle ilişkisine göre:
 * TAM: kendisi ve yönetici zinciri (bütün süreler); MESAI: İK (mesai toplamları, mola/toplantı/görev yok);
 * GELIS_CIKIS: ekip arkadaşı ve ofis müdürü (yalnızca geliş, çıkış, ofis ve gün durumu).
 */
export const SUMMARY_VIEWS = ["TAM", "MESAI", "GELIS_CIKIS"] as const;

/** GET /summaries — kapanmış günlerin özetleri (bugün için /presence/live). */
export const SummariesQuery = z.object({
  from: BusinessDate,
  /** En fazla 62 gün. */
  to: BusinessDate,
  /** Ekibin CRM birim kimliği; alt birimler dahil, aralıkta üye olanlar. */
  ekip: z.string().min(1).max(100).optional(),
  employee_id: z.uuid().optional(),
});

export const SummaryRow = z.object({
  calisan: Person,
  tarih: BusinessDate,
  gorunum: z.enum(SUMMARY_VIEWS),
  /** Raporlu gün, kendisi ve İK dışındakilere IZIN görünür. */
  gun_durumu: DayStatus,
  gelis: Timestamp.nullable(),
  cikis: Timestamp.nullable(),
  tahmini_cikis: z.boolean(),
  ofis: z.string().nullable(),
  // TAM ve MESAI
  mesai_sn: z.number().int().nullable(),
  net_calisma_sn: z.number().int().nullable(),
  beklenen_sn: z.number().int().nullable(),
  tatil_calismasi_sn: z.number().int().nullable(),
  gunluk_sinir_asildi: z.boolean().nullable(),
  // Yalnızca TAM
  aktif_sn: z.number().int().nullable(),
  toplanti_sn: z.number().int().nullable(),
  mola_sn: z.number().int().nullable(),
  saha_sn: z.number().int().nullable(),
  diger_sn: z.number().int().nullable(),
  aciklanmamis_sn: z.number().int().nullable(),
  gorev_orani: z.number().nullable(),
});
export type SummaryRow = z.infer<typeof SummaryRow>;

export const SummariesResponse = z.object({ ozetler: z.array(SummaryRow) });

/** GET /employees/{id}/timeline/{tarih} — gerekçe zorunlu; her çağrı çalışanın erişim kaydına yazılır. */
export const TimelineParams = z.object({ id: z.uuid(), tarih: BusinessDate });
export const TimelineQuery = z.object({
  /** Neden bakıldığı; çalışan "verimi kim gördü" ekranında görür. */
  gerekce: z.string().trim().min(10).max(500),
});

export const TimelineResponse = z.object({
  calisan: Person,
  ozet: DaySummary,
  zaman_cizelgesi: z.array(TimelineEntry),
  /** Çizelgedeki görevlerin başlıkları. */
  gorevler: z.array(z.object({ id: z.uuid(), baslik: z.string() })),
});
