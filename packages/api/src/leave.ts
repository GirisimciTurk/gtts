import { z } from "zod";
import { DecisionRequest, FieldDaysQuery, Person } from "./approvals.js";

/**
 * İzin talepleri ve bakiye (CRM). Şartname v2 → İzin türleri; Yıllık izin bakiyesi; İzin talep ve onay
 * akışı; Raporlu günler. Talep doğrudan yöneticiye gider (vekil ve üst kademe kuralları geçerli);
 * rapor İK'ya gider. Onaylanınca beklenen çalışma takvimi güncellenir.
 */

const Timestamp = z.iso.datetime({ offset: true });

export const LeaveType = z.object({
  id: z.number().int(),
  ad: z.string(),
  birim: z.enum(["GUN", "YARIM_GUN", "SAAT"]),
  bakiyeden_duser: z.boolean(),
  /** Sağlık raporu: İK onaylar, yönetici yalnızca "izinli" görür. */
  ozel_nitelikli: z.boolean(),
});
export const LeaveTypesResponse = z.object({ turler: z.array(LeaveType) });

/** Kapsam izin türünün birimiyle aynı olmalı. Günler çalışanın yerel takvimindedir (05:00–05:00). */
export const LeaveScope = z.discriminatedUnion("kapsam", [
  z.object({ kapsam: z.literal("GUN"), ilk_gun: z.iso.date(), son_gun: z.iso.date() }),
  /** Sabah: mesai başından öğle arası sonuna; öğleden sonra: öğle arası başından mesai sonuna. */
  z.object({ kapsam: z.literal("YARIM_GUN"), tarih: z.iso.date(), yarim: z.enum(["SABAH", "OGLEDEN_SONRA"]) }),
  z.object({ kapsam: z.literal("SAAT"), baslangic: Timestamp, bitis: Timestamp }),
]);

export const LeaveRequestCreate = z.object({
  /** İstemcinin ürettiği kimlik (tekrar gönderimde çift kayıt olmaz). */
  id: z.uuid(),
  leave_type_id: z.number().int(),
  aralik: LeaveScope,
  /** İsteğe bağlı not; başlamış ya da geçmiş tarihli talepte gerekçe olarak zorunlu. Raporda tanı yazılmaz. */
  not_metni: z.string().trim().max(500).optional(),
});

export const LeaveRequest = z.object({
  id: z.uuid(),
  calisan: Person,
  baslangic: Timestamp,
  bitis: Timestamp,
  /** Görenin yetkisine göre null olabilir (ekip arkadaşı; yöneticiye rapor türü). */
  tur: z.string().nullable(),
  durum: z.enum(["BEKLIYOR", "ONAYLANDI", "REDDEDILDI", "IPTAL"]).nullable(),
  /** Takvimde izinli sayılır mı (onaylı ya da onay bekleyen rapor). */
  etkin: z.boolean(),
  dusulen_gun: z.number().nullable(),
  not_metni: z.string().nullable(),
  karar_gerekcesi: z.string().nullable(),
  talep_zamani: Timestamp.nullable(),
  karar_verebilir: z.boolean(),
  iptal_edebilir: z.boolean(),
});

export const LeaveRequestCreated = LeaveRequest.extend({
  /** Bu talep onaylanırsa kalacak yıllık izin bakiyesi (gün). */
  bakiye_sonrasi_gun: z.number(),
});

export const LeaveRequestsQuery = FieldDaysQuery;
export const LeaveRequestsResponse = z.object({ izinler: z.array(LeaveRequest) });

export const LeaveDecisionRequest = DecisionRequest;

export const LeaveCancelRequest = z.object({ gerekce: z.string().trim().max(500).optional() });

export const LeaveBalanceParams = z.object({ employee_id: z.uuid() });

/** İK bakiye düzeltmesi: pozitif ekler, negatif düşer; gerekçe zorunlu. */
export const LeaveBalanceAdjust = z.object({
  gun: z
    .number()
    .refine((g) => g !== 0 && Number.isInteger(g * 2), { message: "Yarım gün katı ve sıfırdan farklı olmalı" })
    .refine((g) => Math.abs(g) <= 100, { message: "En fazla 100 gün" }),
  gerekce: z.string().trim().min(1).max(500),
});

/** Ajan penceresi: izin türleri, kendi talepleri ve bekleyenler düşülünce kalan bakiye. */
export const AgentLeaveResponse = z.object({
  turler: z.array(LeaveType),
  izinler: z.array(LeaveRequest),
  bakiye_gun: z.number(),
  bakiye_sonrasi_gun: z.number(),
});
