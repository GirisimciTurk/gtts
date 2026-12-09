import { z } from "zod";

/**
 * Anlık bildirimler. Zaman Servisi üretir; CRM listeler ve okundu işaretler, ajan yenilerini
 * tepside masaüstü bildirimi olarak gösterir. Kaynaklar: günlük istisnalar (en yakın yönetici ve
 * vekilleri; yasal sınırlar İK'ya da), onaylanmamış tatil takvimi (İK, haftada bir), planlı toplantılar
 * (davet, iptal, yanıt), görev ataması, kapatılan sorun bildirimi (bildiren kişiye), alınan takdir kupası,
 * adıyla sorulan soruya gelen yanıt, serbest uzmanın iş beyanı (gönderilen hafta Pod Liderine, ret serbest
 * uzmana), Açık Görev Pazarı (üstlenme ilanı yayımlayana, iptal üstlenene) ve Başarı Puanı ödülleri (Günün
 * Yıldızı, Haftanın En İyisi, aylık kademe; kazanana), kesinleşen hakediş (serbest uzmana: ödenecek tutar ya da
 * bekletme nedeni), Kahve Ruleti eşleşmesi (katılana) ve Demo Day sahnesi (sahneye alınan işin sahibine).
 * Kayıtlar 90 gün tutulur.
 */
export const NOTIFICATION_TYPES = ["ISTISNA", "TATIL_TAKVIMI", "TOPLANTI", "GOREV", "SORUN_BILDIRIMI", "PUANTAJ", "TAKDIR", "SORU", "BEYAN", "BASARI", "HAKEDIS", "KAHVE", "DEMO_DAY", "PAZARLAMA"] as const;
export const NotificationType = z.enum(NOTIFICATION_TYPES);

export const Notification = z.object({
  id: z.uuid(),
  tur: NotificationType,
  baslik: z.string(),
  govde: z.string(),
  /**
   * CRM'in açacağı ekran: {"ekran":"istisnalar","tarih","employee_id","istisna"},
   * {"ekran":"tatil-takvimi","yil","ulke"}, {"ekran":"toplantilar","toplanti_id"},
   * {"ekran":"gorevler","gorev_id"}, {"ekran":"sorun-bildirimleri","bildirim_id"} ya da {"ekran":"takdir","kupa_id"}; bağlantısız
   * bildirimde boş nesne.
   */
  baglanti: z.record(z.string(), z.unknown()),
  olusturma: z.iso.datetime({ offset: true }),
  okundu: z.iso.datetime({ offset: true }).nullable(),
});
export type Notification = z.infer<typeof Notification>;

/** GET /notifications — izleyenin bildirimleri, yeniden eskiye. */
export const NotificationsQuery = z.object({
  /** Yalnızca okunmamışlar. */
  okunmamis: z
    .enum(["true", "false"])
    .transform((v) => v === "true")
    .optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

export const NotificationsResponse = z.object({
  bildirimler: z.array(Notification),
  okunmamis_sayisi: z.number().int().nonnegative(),
});

/** POST /notifications/read — verilen bildirimleri ya da hepsini okundu işaretler. */
export const NotificationsRead = z
  .object({
    idler: z.array(z.uuid()).min(1).max(200).optional(),
    hepsi: z.literal(true).optional(),
  })
  .refine((b) => (b.idler === undefined) !== (b.hepsi === undefined), { message: "idler ya da hepsi verilmeli (ikisi birden değil)" });

export const NotificationsReadResponse = z.object({
  isaretlenen: z.number().int().nonnegative(),
  okunmamis_sayisi: z.number().int().nonnegative(),
});

/**
 * GET /agent/notifications — cihazın gösterilecek yeni bildirimleri. Ajan `sonra` imlecini saklar;
 * imleç verilmezse liste boş döner ve yalnızca güncel imleç gelir (ilk açılışta eski bildirimler
 * yağmasın). Okunmuş ve 24 saatten eski bildirimler dönmez.
 */
export const AgentNotificationsQuery = z.object({
  sonra: z.coerce.number().int().nonnegative().optional(),
});

export const AgentNotification = z.object({
  id: z.uuid(),
  tur: NotificationType,
  baslik: z.string(),
  govde: z.string(),
  /**
   * Bildirimin açtığı ekran ve parametreleri (bkz. Notification.baglanti); bağlantısız bildirimde null.
   * Tepsi, bildirime tıklanınca ana pencereyi buna göre ilgili sekmede açar.
   */
  baglanti: z.record(z.string(), z.unknown()).nullable(),
});

export const AgentNotificationsResponse = z.object({
  bildirimler: z.array(AgentNotification),
  /** Sonraki çağrıda `sonra` olarak gönderilecek imleç. */
  imlec: z.number().int().nonnegative(),
});

/**
 * GET /agent/notifications/inbox — ajan penceresindeki bildirim çanı: son 30 günün bildirimleri,
 * yeniden eskiye, okunmuşlar dahil; okunmamış sayısı rozette gösterilir.
 */
export const AgentInboxQuery = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

export const AgentInboxItem = z.object({
  id: z.uuid(),
  tur: NotificationType,
  baslik: z.string(),
  govde: z.string(),
  /** Bildirimin açtığı ekran ve parametreleri (bkz. Notification.baglanti); bağlantısız bildirimde null. */
  baglanti: z.record(z.string(), z.unknown()).nullable(),
  olusturma: z.iso.datetime({ offset: true }),
  okundu: z.iso.datetime({ offset: true }).nullable(),
});

export const AgentInboxResponse = z.object({
  bildirimler: z.array(AgentInboxItem),
  okunmamis_sayisi: z.number().int().nonnegative(),
});
