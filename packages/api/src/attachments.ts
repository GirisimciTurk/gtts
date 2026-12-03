import { z } from "zod";

/**
 * Dosya ve fotoğraf ekleri (kanıt). Şartname v2 → Dosya ve fotoğraf ekleri. Yükleme anında SHA-256
 * özeti ve sunucu zamanı kayda geçer, dosya değiştirilemez depoya yazılır. Bir eki, bağlı olduğu kaydı
 * görebilen görür; sağlık raporunu yalnızca çalışan ve İK görür.
 */

export const ATTACHMENT_RECORDS = ["GOREV", "GUNLUK_RAPOR", "SAHA", "DUZELTME", "IZIN", "RAPOR"] as const;

/** Yükleme: dosya çok parçalı gövdede (`dosya` alanı), bağlı kayıt sorgu dizgisinde. */
export const AttachmentUploadQuery = z.object({
  kayit_turu: z.enum(ATTACHMENT_RECORDS),
  /** GOREV: görev; GUNLUK_RAPOR: günlük plan/rapor; SAHA: saha bildirimi; DUZELTME: düzeltme talebi; IZIN / RAPOR: izin talebi. */
  kayit_id: z.uuid(),
});

export const AttachmentListQuery = AttachmentUploadQuery;
export const AttachmentParams = z.object({ id: z.uuid() });

export const Attachment = z.object({
  id: z.uuid(),
  kayit_turu: z.enum(ATTACHMENT_RECORDS),
  kayit_id: z.uuid(),
  dosya_adi: z.string(),
  mime: z.string(),
  boyut_bayt: z.number().int(),
  sha256: z.string().length(64),
  yukleyen: z.uuid(),
  kaynak: z.enum(["CRM", "AJAN", "MOBIL"]).nullable(),
  yukleme_zamani: z.iso.datetime({ offset: true }),
  /** Fotoğrafın EXIF çekim zamanı (varsa). */
  cekim_zamani: z.iso.datetime({ offset: true }).nullable(),
  /** Çekim ile yükleme arasında 24 saatten fazla fark var: eski bir fotoğraf olabilir. */
  cekim_farki_uyarisi: z.boolean(),
  ozel_nitelikli: z.boolean(),
  durum: z.enum(["AKTIF", "GERI_CEKILDI", "KARANTINA", "IMHA"]),
  /** Yükleyen 24 saat içinde geri çekebilir. */
  geri_cekilebilir: z.boolean(),
});
export type Attachment = z.infer<typeof Attachment>;

export const AttachmentsResponse = z.object({ ekler: z.array(Attachment) });

export const AttachmentVerifyResponse = z.object({
  id: z.uuid(),
  dosya_adi: z.string(),
  sha256_kayitli: z.string(),
  sha256_hesaplanan: z.string(),
  eslesiyor: z.boolean(),
  yukleyen: z.object({ employee_id: z.uuid(), ad_soyad: z.string().nullable() }),
  yukleme_zamani: z.iso.datetime({ offset: true }),
  kilit_bitis: z.iso.datetime({ offset: true }),
  /** Erişim geçmişi (görüntüleme ve indirme). */
  erisimler: z.array(z.object({ goruntuleyen: z.string().nullable(), kapsam: z.string(), zaman: z.iso.datetime({ offset: true }) })),
});

/**
 * Ajan yüklemesi: dosya çok parçalı gövdede. Akşam raporu eki (GUNLUK_RAPOR) için kayıt kimliği yerine
 * `tarih` verilebilir (gün kaydı yoksa açılır). Ajan fotoğrafı konum bilgisini silmek için yeniden
 * kodlar; EXIF çekim zamanını önceden okuyup `cekim_zamani` ile gönderir.
 */
export const AgentAttachmentQuery = z
  .object({
    kayit_turu: z.enum(ATTACHMENT_RECORDS),
    kayit_id: z.uuid().optional(),
    tarih: z.union([z.iso.date(), z.literal("bugun")]).optional(),
    cekim_zamani: z.iso.datetime({ offset: true }).optional(),
  })
  .refine((q) => q.kayit_id || (q.kayit_turu === "GUNLUK_RAPOR" && q.tarih), {
    message: "kayit_id gerekli (akşam raporu için tarih de verilebilir)",
    path: ["kayit_id"],
  });

/** İK imha emri (onay). Silmeyi imha hesabıyla çalışan ayrı araç yapar; tutanak o sırada üretilir. */
export const AttachmentDestroyRequest = z.object({ gerekce: z.string().trim().min(1).max(1000) });

export const AttachmentDestruction = z.object({
  id: z.uuid(),
  attachment_id: z.uuid(),
  dosya_adi: z.string(),
  talep_eden: z.uuid(),
  gerekce: z.string(),
  onay_zamani: z.iso.datetime({ offset: true }),
  durum: z.enum(["ONAYLANDI", "TAMAMLANDI"]),
  imha_zamani: z.iso.datetime({ offset: true }).nullable(),
  /** İmha tutanağı (imha edilince): ek kimliği, özet, onay, imha hesabı, silinen sürümler. */
  tutanak: z.record(z.string(), z.unknown()).nullable(),
});

export const AttachmentDestructionsResponse = z.object({ imhalar: z.array(AttachmentDestruction) });

/** Kişi bazında imha tutanağı (şartname v2 → İmha): saklama süresi dolan çalışanın verisi silindi. */
export const PersonDestruction = z.object({
  id: z.uuid(),
  /** Kişi kimliği: CRM personel numarası (ad ve e-posta artık tutulmaz). */
  crm_personel_id: z.string(),
  ayrilis: z.iso.date(),
  imha_zamani: z.iso.datetime({ offset: true }),
  /** İmha aracını çalıştıran görevli. */
  imha_hesabi: z.string(),
  /** Tablo adı → silinen satır sayısı. */
  silinen: z.record(z.string(), z.number().int()),
  dosya_sayisi: z.number().int(),
  silinen_surum: z.number().int(),
});
/** GET /person-destructions — İK. `bekleyen`: saklama süresi dolmuş, henüz imha edilmemiş çalışan sayısı. */
export const PersonDestructionsResponse = z.object({ imhalar: z.array(PersonDestruction), bekleyen: z.number().int() });
