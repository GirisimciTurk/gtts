/**
 * CRM raporları (/crm-reports). Şartname v2 → CRM ekranları → Aylık bordro çıktısı.
 * Süreler saniye cinsindendir; CSV çıktısında saat (iki ondalık) olarak verilir.
 */
import { z } from "zod";
import { DayStatus } from "./crm.js";

export const PayrollQuery = z.object({
  ay: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, "YYYY-AA"),
  /** Ofis kodu (CRM); verilmezse bütün ofisler. */
  ofis: z.string().min(1).max(20).optional(),
  format: z.enum(["json", "csv", "xlsx"]).default("json"),
  /** Yalnızca CSV: kişi başına bir satır (ozet) ya da gün başına bir satır (gunluk). XLSX ikisini ayrı sayfalarda verir. */
  gorunum: z.enum(["ozet", "gunluk"]).default("ozet"),
});
export type PayrollQuery = z.infer<typeof PayrollQuery>;

export const PayrollDay = z.object({
  tarih: z.iso.date(),
  gun_durumu: DayStatus,
  gelis: z.iso.datetime({ offset: true }).nullable(),
  cikis: z.iso.datetime({ offset: true }).nullable(),
  /** Çıkış kapanış olayı olmadan, son etkinlikten belirlendi. */
  tahmini_cikis: z.boolean(),
  net_calisma_sn: z.number().int(),
  beklenen_sn: z.number().int(),
  tatil_calismasi_sn: z.number().int(),
  /** Bilgi amaçlı; net çalışmaya dahil değildir. */
  aciklanmamis_sn: z.number().int(),
  gunluk_sinir_asildi: z.boolean(),
});
export type PayrollDay = z.infer<typeof PayrollDay>;

export const PayrollWeek = z.object({
  /** Pazartesi. Hafta, bittiği (Pazar) ayın çıktısında yer alır. */
  hafta_baslangic: z.iso.date(),
  net_calisma_sn: z.number().int(),
  fazla_sn: z.number().int(),
  /** Yöneticinin onayladığı fazla çalışma (en çok fazla_sn); karar verilmemişse null. */
  onayli_fazla_sn: z.number().int().nullable(),
  /** Fazla çalışma var ve karar bekliyor (verilmedi ya da karardan sonra hesap değişti). */
  onay_bekliyor: z.boolean(),
});

export const PayrollEmployee = z.object({
  employee_id: z.uuid(),
  crm_personel_id: z.string(),
  ad_soyad: z.string().nullable(),
  ofis: z.string().nullable(),
  saat_dilimi: z.string(),
  gunler: z.array(PayrollDay),
  /** Haftalık 45 saat kuralı yalnızca Türkiye'deki çalışanlara uygulanır; diğerlerinde boş. */
  haftalar: z.array(PayrollWeek),
  toplam: z.object({
    calisilan_gun: z.number().int(),
    net_calisma_sn: z.number().int(),
    beklenen_sn: z.number().int(),
    /** Haftalık 45 saati aşan süre; kural uygulanmıyorsa null. */
    haftalik_fazla_sn: z.number().int().nullable(),
    /** Onaylanan fazla çalışma; kural uygulanmıyorsa null. Kararı bekleyen haftalar sayılmaz. */
    onayli_fazla_sn: z.number().int().nullable(),
    /** Fazla çalışması kararı bekleyen hafta sayısı. */
    onay_bekleyen_hafta: z.number().int(),
    tatil_calismasi_sn: z.number().int(),
    aciklanmamis_sn: z.number().int(),
    izin_gun: z.number(),
    raporlu_gun: z.number().int(),
    devamsiz_gun: z.number().int(),
  }),
});
export type PayrollEmployee = z.infer<typeof PayrollEmployee>;

export const PayrollResponse = z.object({
  ay: z.string(),
  /** Ay bitti ve bütün günler yeniden hesaplandı; false ise değerler değişebilir. */
  kesin: z.boolean(),
  kisiler: z.array(PayrollEmployee),
});
export type PayrollResponse = z.infer<typeof PayrollResponse>;

/**
 * Kişi başına geliş-çıkış çizelgesi (puantaj dosyaları): istenen tarih aralığında her gün için geliş ve çıkış
 * saati. Yalnızca İK ve muhasebe. `format=xlsx` her kişi için ayrı bir Excel dosyası üretir ve hepsini tek
 * ZIP olarak verir; `kisi` verilirse yalnızca o kişinin Excel dosyası iner. Kaynak bordroyla aynıdır
 * (kapanmış günlerin özetleri); süren gün boş kalır.
 */
export const ATTENDANCE_SHEETS_MAX_DAYS = 366;
export const AttendanceSheetsQuery = z.object({
  from: z.iso.date(),
  to: z.iso.date(),
  /** Ofis kodu (CRM); verilmezse bütün ofisler. */
  ofis: z.string().min(1).max(20).optional(),
  /** Yalnızca bu kişi: ZIP yerine tek Excel dosyası. */
  kisi: z.uuid().optional(),
  format: z.enum(["json", "xlsx"]).default("json"),
});
export type AttendanceSheetsQuery = z.infer<typeof AttendanceSheetsQuery>;

export const AttendanceSheetDay = z.object({
  tarih: z.iso.date(),
  /** Gün henüz kapanmadıysa ya da o gün için kayıt yoksa null. */
  gun_durumu: DayStatus.nullable(),
  gelis: z.iso.datetime({ offset: true }).nullable(),
  cikis: z.iso.datetime({ offset: true }).nullable(),
  /** Çıkış kapanış olayı olmadan, son etkinlikten belirlendi. */
  tahmini_cikis: z.boolean(),
  /** Mesai bekleniyordu ama gelinmedi (iş günü, izin ya da tatil değil). */
  gelmedi: z.boolean(),
});
export type AttendanceSheetDay = z.infer<typeof AttendanceSheetDay>;

export const AttendanceSheetsResponse = z.object({
  from: z.iso.date(),
  to: z.iso.date(),
  /** Aralığın bütün günleri kapandı ve yeniden hesaplama kuyruğu boş: değerler değişmez. */
  kesin: z.boolean(),
  kisiler: z.array(
    z.object({
      employee_id: z.uuid(),
      crm_personel_id: z.string(),
      ad_soyad: z.string().nullable(),
      ofis: z.string().nullable(),
      saat_dilimi: z.string(),
      /** Aralığın her günü, sırayla. */
      gunler: z.array(AttendanceSheetDay),
    }),
  ),
});
export type AttendanceSheetsResponse = z.infer<typeof AttendanceSheetsResponse>;

/**
 * GET /crm-reports/time-by — birimlere harcanan zaman. Yalnızca yöneticiler, yalnızca kendi alt
 * birimleri (zaman aralığının o tarihteki birimine göre). Mola dışındaki bütün süre (net çalışma) sayılır;
 * müşteri, proje ya da iş türü belirtilmemiş süre `anahtar: null` satırında toplanır.
 */
export const TIME_BY_DIMENSIONS = ["musteri", "proje", "departman", "is_turu"] as const;
export const TimeByQuery = z.object({
  boyut: z.enum(TIME_BY_DIMENSIONS),
  from: z.iso.date(),
  to: z.iso.date(),
  /** Yalnızca bu birim ve alt birimleri (izleyenin yönettiği birimlerden biri olmalı). */
  birim: z.uuid().optional(),
  format: z.enum(["json", "csv", "xlsx"]).default("json"),
});
export type TimeByQuery = z.infer<typeof TimeByQuery>;

export const TimeByRow = z.object({
  /** Müşteri: CRM müşteri numarası; proje ve departman: kimlik; iş türü: kod. Belirtilmemiş süre: null. */
  anahtar: z.string().nullable(),
  /** Proje ve departman adı; müşteri adını CRM gösterir. */
  ad: z.string().nullable(),
  sure_sn: z.number().int(),
  kisi_sayisi: z.number().int(),
  /** `donemler` ile aynı sırada, dönem başına süre (sn). */
  seri: z.array(z.number().int()),
});

export const TimeByResponse = z.object({
  boyut: z.enum(TIME_BY_DIMENSIONS),
  from: z.iso.date(),
  to: z.iso.date(),
  /** Eğilim dönemi: aralık 62 günü aşmıyorsa hafta (Pazartesi), aşıyorsa ay. */
  donem: z.enum(["hafta", "ay"]),
  donemler: z.array(z.iso.date()),
  toplam_sn: z.number().int(),
  kisi_sayisi: z.number().int(),
  satirlar: z.array(TimeByRow),
});
export type TimeByResponse = z.infer<typeof TimeByResponse>;

/**
 * GET /crm-reports/customers/{musteri} — CRM müşteri kartındaki zaman sekmesi. Yalnızca yöneticiler;
 * süreler izleyenin yönettiği birimlerle sınırlıdır (şirket toplamını kök birimi yöneten genel müdür görür).
 */
export const CustomerTimeParams = z.object({ musteri: z.string().min(1).max(64) });
export const CustomerTimeQuery = z.object({ birim: z.uuid().optional() });

export const CustomerTask = z.object({
  task_id: z.uuid(),
  baslik: z.string(),
  /** IPTAL: çalışanın kendi açıp sonradan iptal ettiği görev (süresi kalır). */
  durum: z.enum(["ACIK", "TAMAMLANDI", "IPTAL"]),
  atanan: z.object({ employee_id: z.uuid(), ad_soyad: z.string().nullable() }),
  sure_sn: z.number().int(),
  bu_ay_sn: z.number().int(),
});

export const CustomerFieldVisit = z.object({
  id: z.uuid(),
  employee_id: z.uuid(),
  ad_soyad: z.string().nullable(),
  /** Gerçekleşen aralık; yoksa planlanan. */
  baslangic: z.iso.datetime({ offset: true }),
  bitis: z.iso.datetime({ offset: true }),
  gerceklesti: z.boolean(),
  not_metni: z.string().nullable(),
});

export const CustomerTimeResponse = z.object({
  musteri: z.string(),
  /** true: izleyen şirketin tamamını görür (genel müdür); false: yalnızca kendi birimleri. */
  sirket_geneli: z.boolean(),
  /** İzleyenin saat dilimine göre bu ay (YYYY-MM). */
  ay: z.string(),
  bu_ay_sn: z.number().int(),
  toplam_sn: z.number().int(),
  kisi_sayisi: z.number().int(),
  ilk_tarih: z.iso.date().nullable(),
  son_tarih: z.iso.date().nullable(),
  /** En çok zaman alan görevler (en fazla 10). */
  gorevler: z.array(CustomerTask),
  /** Göreve bağlı olmayan süre: müşteriyle etiketli toplantılar, dağıtılmamış saha süresi. */
  gorevsiz_sn: z.number().int(),
  /** Onaylı saha ziyaretleri, yeniden eskiye (en fazla 20). */
  saha_ziyaretleri: z.array(CustomerFieldVisit),
});
export type CustomerTimeResponse = z.infer<typeof CustomerTimeResponse>;

/**
 * GET /crm-reports/meeting-load — toplantı yükü: kişi ve ekip başına haftalık toplantı saati ve
 * toplantının net çalışmaya oranı. Yalnızca yöneticiler, yalnızca kendi alt birimleri.
 */
export const MeetingLoadQuery = z.object({
  from: z.iso.date(),
  to: z.iso.date(),
  birim: z.uuid().optional(),
  format: z.enum(["json", "csv", "xlsx"]).default("json"),
  /** CSV'de hangi tablo (XLSX iki sayfayı da içerir). */
  gorunum: z.enum(["kisi", "ekip"]).default("kisi"),
});

const MeetingLoadTotals = z.object({
  toplanti_sn: z.number().int(),
  /** Net çalışma (mola dışı süre). */
  calisma_sn: z.number().int(),
  /** toplanti_sn / calisma_sn, 0–1; çalışma yoksa 0. */
  oran: z.number(),
  /** Hafta başına toplantı süresi, `haftalar` ile aynı sırada. */
  haftalik: z.array(z.number().int()),
  /** Çalışılan hafta başına ortalama toplantı süresi. */
  haftalik_ortalama_sn: z.number().int(),
});

export const MeetingLoadResponse = z.object({
  from: z.iso.date(),
  to: z.iso.date(),
  /** Hafta başlangıçları (Pazartesi). */
  haftalar: z.array(z.iso.date()),
  kisiler: z.array(
    MeetingLoadTotals.extend({
      employee_id: z.uuid(),
      crm_personel_id: z.string(),
      ad_soyad: z.string().nullable(),
      /** Aralıktaki son çalışma gününün birimi. */
      birim: z.object({ id: z.uuid(), ad: z.string() }).nullable(),
    }),
  ),
  ekipler: z.array(MeetingLoadTotals.extend({ id: z.uuid(), ad: z.string(), kisi_sayisi: z.number().int() })),
  toplam: MeetingLoadTotals.extend({ kisi_sayisi: z.number().int() }),
});
export type MeetingLoadResponse = z.infer<typeof MeetingLoadResponse>;
