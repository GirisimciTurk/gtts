import { z } from "zod";
import { Person } from "./approvals.js";

/**
 * GET /exceptions — Günlük istisnalar. Şartname v2 → CRM ekranları → Günlük istisnalar; Fazla çalışma
 * ve yasal sınırlar; Ofis eşlemesi ("farklı ağ"). Yönetici yönetici zincirindeki kişileri tüm türlerle,
 * İK herkesi yalnızca geç gelme, erken çıkma ve yasal sınır türleriyle görür.
 * Uyarılar yalnızca çalışma beklenen saatler için üretilir (tatil, izin, rapor saatleri hariç).
 */
export const ExceptionsQuery = z.object({
  tarih: z.iso.date(),
  /** CRM birim kimliği; verilirse yalnızca o birim ve alt birimleri. */
  ekip: z.string().min(1).max(100).optional(),
});

export const EXCEPTION_TYPES = [
  /** Beklenen başlangıçtan 10 dakikadan fazla sonra geldi (bugün henüz gelmediyse gerceklesen null). */
  "GEC_GELME",
  /** Beklenen bitişten 20 dakikadan fazla önce çıktı (son işlemi son 20 dakikadaysa zamanında sayılır). */
  "ERKEN_CIKMA",
  /** Çıkış tahmini (son olay HEARTBEAT; çıkış unutuldu). */
  "CIKIS_TAHMINI",
  /** Açıklanmamış süre 60 dakikayı aştı. */
  "ACIKLANMAMIS_60",
  /** Çalışma beklenen günde yerel 11:00'e kadar plan girilmedi. */
  "PLAN_YOK",
  /** Ofis cihazı kayıtlı ağ dışında (saha günü hariç). */
  "FARKLI_AG",
  /** Ajan durduruldu (AGENT_STOP). */
  "AJAN_DURDURMA",
  /** Günlük net çalışma 11 saati aştı. */
  "GUNLUK_SINIR",
  /** Günlük mola hakkı aşıldı (kişide ya da ekibinden yukarı ilk birimde tanımlıysa); deger mola, esik hak (sn). */
  "MOLA_ASIMI",
  /** Yıllık fazla çalışma 220 saate (ön uyarı) ya da 270 saate ulaştı. */
  "YILLIK_TAVAN",
] as const;
export const ExceptionType = z.enum(EXCEPTION_TYPES);
export type ExceptionType = z.infer<typeof ExceptionType>;

export const ExceptionItem = z.object({
  calisan: Person,
  tur: ExceptionType,
  /** Beklenen an (geç gelme, erken çıkma). */
  beklenen: z.iso.datetime({ offset: true }).nullable(),
  /** Gerçekleşen an (geliş, çıkış). */
  gerceklesen: z.iso.datetime({ offset: true }).nullable(),
  /** Süre (açıklanmamış, net çalışma, yıllık fazla çalışma) ya da olay sayısı. */
  deger: z.number().nullable(),
  /** YILLIK_TAVAN için aşılan eşik (sn). */
  esik: z.number().nullable(),
});

export const ExceptionsResponse = z.object({ tarih: z.iso.date(), istisnalar: z.array(ExceptionItem) });
export type ExceptionsResponse = z.infer<typeof ExceptionsResponse>;
