import { z } from "zod";
import { CompanyKind } from "./company.js";

/**
 * Yönetim (/manage/...) — 2026-12-04 kararı: personel, mesai, birimler, mola kuralları ve yetkiler
 * SyncHUB'da yönetilir; CRM yalnızca giriş kimliği sağlar.
 *
 * Yetki modeli: rol şablonları + kişiye özel yetkiler. Her atamanın kapsamı bir birim (alt birimleri
 * dahil) ya da tüm şirkettir. Kişiden kaldırılan yetki şablondan gelse bile etkisizdir. Şirket
 * biriminin yöneticisi (genel müdür, vekaleti dahil) her yetkiye şirket genelinde sahiptir; birim
 * yöneticileri yönettikleri birimlerde PERSONEL_GORUNTULE ve GOREV_ATA'ya kendiliğinden sahiptir.
 * Yetki veren yalnızca kendi sahip olduğu yetkiyi, kendi kapsamı içinde verebilir; kendine veremez.
 */

export const PERMISSIONS = [
  "PERSONEL_GORUNTULE",
  "PERSONEL_EKLE",
  "PERSONEL_DUZENLE",
  "PERSONEL_CIKAR",
  "MESAI_DUZENLE",
  "MOLA_DUZENLE",
  "BIRIM_YONET",
  "GOREV_ATA",
  "YETKI_VER",
  "IK",
  "MUHASEBE",
  "SISTEM_YONETIMI",
  "PAZARLAMA",
] as const;
export const Permission = z.enum(PERMISSIONS);
export type Permission = z.infer<typeof Permission>;

/** Yalnızca şirket genelinde verilebilen yetkiler (birim kapsamı anlamsız). */
export const COMPANY_ONLY_PERMISSIONS: readonly Permission[] = ["IK", "MUHASEBE", "SISTEM_YONETIMI", "PAZARLAMA"];

/** Ekranlarda gösterilen ad ve açıklama. */
export const PERMISSION_INFO: Record<Permission, { ad: string; aciklama: string }> = {
  PERSONEL_GORUNTULE: { ad: "Personeli görüntüle", aciklama: "Kapsamdaki kişilerin kartlarını, mesai ve mola ayarlarını görür" },
  PERSONEL_EKLE: { ad: "İşe al", aciklama: "Kapsamdaki birimlere yeni personel ekler" },
  PERSONEL_DUZENLE: { ad: "Personel kartını düzenle", aciklama: "Ad, e-posta, birim ve ofis değiştirir" },
  PERSONEL_CIKAR: { ad: "İşten çıkar", aciklama: "Ayrılış tarihi girer; kişi sisteme giremez, ajanı kayıt göndermez" },
  MESAI_DUZENLE: { ad: "Mesai saatlerini belirle", aciklama: "Giriş-çıkış saatleri, çalışma günleri, saat dilimi" },
  MOLA_DUZENLE: { ad: "Mola kurallarını belirle", aciklama: "Günlük mola hakkı, boşta sayılma eşiği; şirket genelinde ofis öğle arası" },
  BIRIM_YONET: { ad: "Birimleri yönet", aciklama: "Birim açar, adını, üst birimini ve yöneticisini değiştirir" },
  GOREV_ATA: { ad: "Görev ata", aciklama: "Kapsamdaki kişilere görev atar" },
  YETKI_VER: { ad: "Yetki ver", aciklama: "Kendi sahip olduğu yetkileri, kendi kapsamında başkalarına verir ve geri alır" },
  IK: { ad: "İnsan kaynakları", aciklama: "İzin, rapor ve yasal sınır ekranları (şirket geneli)" },
  MUHASEBE: { ad: "Muhasebe", aciklama: "Bordro ve muhasebe raporları (şirket geneli)" },
  SISTEM_YONETIMI: { ad: "Sistem yönetimi", aciklama: "Ofisler, cihazlar, sistem sağlığı (şirket geneli)" },
  PAZARLAMA: { ad: "Pazarlama", aciklama: "İş kataloğu, pazarlamacı eşleştirme, satış onayı ve satış ilanları (şirket geneli)" },
};

const LocalTime = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "SS:DD biçiminde olmalı");
const Ref = z.object({ id: z.uuid(), ad: z.string().nullable() });

/** Bir yetkinin kapsamı: şirket geneli ya da birimler (alt birimler dahil, açılmış liste). */
export const PermissionScope = z.object({
  yetki: Permission,
  sirket: z.boolean(),
  birimler: z.array(z.uuid()),
  /** Nereden geldiği: GENEL_MUDUR, YONETICI, ROL (CRM token'ı), SABLON, KISI. */
  kaynaklar: z.array(z.enum(["GENEL_MUDUR", "YONETICI", "ROL", "SABLON", "KISI"])),
});
export type PermissionScope = z.infer<typeof PermissionScope>;

/**
 * Çalışma türü (SynergyHub, 2026-12-08). SERBEST: serbest uzman (freelancer). Masaüstü ajanını kaydedemez;
 * mesaisi, mola hakkı, vardiyası, izin hak edişi, günlük hesabı, istisnası ve puantajı yoktur. Saat zorunluluğu
 * ve izleme serbest çalışanı gizli işçi yapar (TR: SGK, DE: Scheinselbstständigkeit, ABD: IRS/DOL).
 * PAZARLAMACI (2026-12-09): şirket dışından satış getiren pazarlamacı; serbest uzman gibi izlenmez, tahsilattan
 * komisyon alır ve yalnızca kendi alanına girer (şirket içi ekranlar, yetkiler ve topluluk özellikleri kapalı).
 */
export const CALISMA_TURLERI = ["TAM_ZAMANLI", "SERBEST", "PAZARLAMACI"] as const;
export const CalismaTuru = z.enum(CALISMA_TURLERI);
export type CalismaTuru = z.infer<typeof CalismaTuru>;

export const ManageMeResponse = z.object({
  employee_id: z.uuid(),
  /** Head of the company or one of its administrators: every permission, company-wide. */
  genel_mudur: z.boolean(),
  /** Head of the company itself: only they hand it over. */
  sahip: z.boolean(),
  /** Oturumdaki kişinin çalışma türü: serbest uzmana mesai, izin ve puantaj ekranları gösterilmez. */
  calisma_turu: CalismaTuru,
  yetkiler: z.array(PermissionScope),
  /** Company of this session. `ana`: the first company, which also runs the server. */
  sirket: z.object({ id: z.uuid(), ad: z.string(), tur: CompanyKind, ana: z.boolean() }),
});
export type ManageMeResponse = z.infer<typeof ManageMeResponse>;

// ---- Personel ----

/** Kişinin çalıştığı şehir (Boston, Berlin, İstanbul, Ankara…). */
const Sehir = z.string().trim().min(1).max(60);

export const ManagedEmployee = z.object({
  id: z.uuid(),
  crm_personel_id: z.string(),
  ad_soyad: z.string().nullable(),
  eposta: z.string().nullable(),
  birim: Ref.nullable(),
  ofis_kodu: z.string().nullable(),
  calisma_turu: CalismaTuru,
  sehir: z.string().nullable(),
  ulke: z.string(),
  saat_dilimi: z.string(),
  mesai_baslangic: LocalTime.nullable(),
  mesai_bitis: LocalTime.nullable(),
  calisma_gunleri: z.array(z.number().int()),
  /** Esnek mesai: beklenen süre aynı, geç gelme ve erken çıkma aranmaz. */
  esnek_mesai: z.boolean(),
  /** Kişiye özel günlük mola hakkı (dk); null: birimden gelir. */
  gunluk_mola_dk: z.number().int().nullable(),
  /** Uygulanan mola hakkı (kişi ya da birim zinciri); null: kural yok. */
  etkin_mola_dk: z.number().int().nullable(),
  ise_giris: z.iso.date().nullable(),
  /**
   * Ayrılış tarihi. `aktif` true iken dolu ise ileri tarihli (planlanmış) ayrılıştır: kişi o günün sonuna
   * kadar çalışır, gün bitince pasifleşir; DELETE /manage/employees/{id}/terminate ile geri alınır.
   */
  ayrilis: z.iso.date().nullable(),
  aktif: z.boolean(),
  /** Yöneticisi olduğu birimler. */
  yonettigi: z.array(Ref),
  genel_mudur: z.boolean(),
  /** Company administrator: the head's permissions and view, except handing the company over. */
  sirket_yoneticisi: z.boolean(),
});

/** PUT /manage/employees/{id}/admin */
export const EmployeeAdminSet = z.object({ yonetici: z.boolean() });
export type ManagedEmployee = z.infer<typeof ManagedEmployee>;

export const ManagedEmployeesQuery = z.object({ durum: z.enum(["aktif", "ayrilan", "hepsi"]).default("aktif") });
export const ManagedEmployeesResponse = z.object({ personel: z.array(ManagedEmployee) });
export const ManagedEmployeeParams = z.object({ id: z.uuid() });

export const EmployeeCreate = z.object({
  ad_soyad: z.string().trim().min(1).max(200),
  eposta: z.email().max(200),
  birim_id: z.uuid(),
  ofis_kodu: z.string().min(1).max(50).nullable().default(null),
  /** SERBEST ve PAZARLAMACI'da mesai ve mola hakkı verilmez (verilirse 400); masaüstü ajanı kaydedilemez. */
  calisma_turu: CalismaTuru.default("TAM_ZAMANLI"),
  sehir: Sehir.nullable().default(null),
  ulke: z.string().regex(/^[A-Z]{2}$/, "ISO 3166-1 alfa-2 (ör. TR)").default("TR"),
  saat_dilimi: z.string().min(1).max(100).default("Europe/Istanbul"),
  mesai_baslangic: LocalTime.nullable().default("09:00"),
  mesai_bitis: LocalTime.nullable().default("18:00"),
  calisma_gunleri: z.array(z.number().int().min(1).max(7)).min(1).max(7).default([1, 2, 3, 4, 5]),
  esnek_mesai: z.boolean().default(false),
  /** Varsayılan bugün (kişinin saat dilimiyle). */
  ise_giris: z.iso.date().optional(),
  gunluk_mola_dk: z.number().int().min(0).max(480).nullable().default(null),
});
export type EmployeeCreate = z.infer<typeof EmployeeCreate>;

/**
 * Toplu işe alma (Excel/CSV'den). Hepsi ya da hiçbiri: bir satırda hata varsa kimse eklenmez ve satır
 * hataları döner. `uygula: false` yalnızca doğrular (önizleme).
 */
export const EmployeeImport = z.object({
  kisiler: z.array(EmployeeCreate).min(1).max(500),
  uygula: z.boolean().default(false),
});
export const EmployeeImportResponse = z.object({
  uygulandi: z.boolean(),
  satirlar: z.array(
    z.object({
      /** 0'dan başlayan satır sırası (`kisiler` dizisinde). */
      sira: z.number().int(),
      durum: z.enum(["HAZIR", "EKLENDI", "HATA"]),
      hata: z.string().nullable(),
      /** Eklendiyse üretilen personel numarası. */
      personel_no: z.string().nullable(),
    }),
  ),
});
export type EmployeeImportResponse = z.infer<typeof EmployeeImportResponse>;

/** Kısmi güncelleme. Alanlar yetkiye göre gruplanır: kart (PERSONEL_DUZENLE), mesai (MESAI_DUZENLE), mola (MOLA_DUZENLE). */
export const EmployeeUpdate = z
  .object({
    ad_soyad: z.string().trim().min(1).max(200),
    eposta: z.email().max(200),
    birim_id: z.uuid(),
    ofis_kodu: z.string().min(1).max(50).nullable(),
    sehir: Sehir.nullable(),
    /**
     * Çalışma türü (MESAI_DUZENLE). SERBEST'e ya da PAZARLAMACI'ya geçişte mesai ve mola hakkı silinir, vardiya atamaları
     * kalkar; kayıtlı etkin cihazı olan kişi önce cihazını sildirmelidir (409).
     */
    calisma_turu: CalismaTuru,
    ulke: z.string().regex(/^[A-Z]{2}$/),
    saat_dilimi: z.string().min(1).max(100),
    mesai_baslangic: LocalTime.nullable(),
    mesai_bitis: LocalTime.nullable(),
    calisma_gunleri: z.array(z.number().int().min(1).max(7)).min(1).max(7),
    esnek_mesai: z.boolean(),
    gunluk_mola_dk: z.number().int().min(0).max(480).nullable(),
  })
  .partial()
  .refine((o) => Object.keys(o).length > 0, "En az bir alan verilmeli");
export type EmployeeUpdate = z.infer<typeof EmployeeUpdate>;

export const EmployeeTerminate = z.object({
  /**
   * Ayrılış tarihi (son çalışma günü; çalışanın saat dilimiyle). Bugün ya da geçmiş: kişi hemen pasifleşir.
   * İleri tarih (en fazla bir yıl): çıkış planlanır, kişi o günün sonuna kadar aktif kalır; gün bitince
   * günlük iş pasifleştirir (denetim kaydı PERSONEL_CIKAR). Planlı çıkış yeniden gönderilerek değiştirilir,
   * DELETE /manage/employees/{id}/terminate ile geri alınır.
   */
  ayrilis: z.iso.date(),
  gerekce: z.string().max(500).nullable().default(null),
});

// ---- Birimler ----

export const ManagedUnit = z.object({
  id: z.uuid(),
  crm_birim_id: z.string().nullable(),
  ad: z.string(),
  tur: z.enum(["SIRKET", "DEPARTMAN", "EKIP"]),
  ust_birim_id: z.uuid().nullable(),
  yonetici: Ref.nullable(),
  /** Boşta sayılma eşiği (sn); null: üst birimden, yoksa sistem varsayılanı. */
  bosta_esigi_sn: z.number().int().nullable(),
  gunluk_mola_dk: z.number().int().nullable(),
  kisi_sayisi: z.number().int(),
});
export type ManagedUnit = z.infer<typeof ManagedUnit>;
export const ManagedUnitsResponse = z.object({ birimler: z.array(ManagedUnit) });
export const ManagedUnitParams = z.object({ id: z.uuid() });

export const UnitCreate = z.object({
  ad: z.string().trim().min(1).max(200),
  tur: z.enum(["DEPARTMAN", "EKIP"]),
  ust_birim_id: z.uuid(),
  yonetici_id: z.uuid().nullable().default(null),
  bosta_esigi_sn: z.number().int().min(300).max(3600).optional(),
  gunluk_mola_dk: z.number().int().min(0).max(480).nullable().default(null),
});
export const UnitUpdate = z
  .object({
    ad: z.string().trim().min(1).max(200),
    ust_birim_id: z.uuid(),
    yonetici_id: z.uuid().nullable(),
    bosta_esigi_sn: z.number().int().min(300).max(3600).nullable(),
    gunluk_mola_dk: z.number().int().min(0).max(480).nullable(),
  })
  .partial()
  .refine((o) => Object.keys(o).length > 0, "En az bir alan verilmeli");

// ---- Ofisler (öğle arası) ----

export const ManagedOffice = z.object({
  kod: z.string(),
  ad: z.string(),
  saat_dilimi: z.string(),
  ogle_baslangic: LocalTime.nullable(),
  ogle_bitis: LocalTime.nullable(),
});
export type ManagedOffice = z.infer<typeof ManagedOffice>;
export const ManagedOfficesResponse = z.object({ ofisler: z.array(ManagedOffice) });
export const ManagedOfficeParams = z.object({ kod: z.string().min(1).max(50) });
export const OfficeLunchUpdate = z
  .object({ ogle_baslangic: LocalTime.nullable(), ogle_bitis: LocalTime.nullable() })
  .refine((o) => (o.ogle_baslangic === null) === (o.ogle_bitis === null), "Başlangıç ve bitiş birlikte verilmeli")
  .refine((o) => o.ogle_baslangic === null || o.ogle_baslangic < o.ogle_bitis!, "Bitiş başlangıçtan sonra olmalı");

// ---- Yetkiler ----

export const PermissionTemplate = z.object({
  id: z.uuid(),
  ad: z.string(),
  aciklama: z.string().nullable(),
  yetkiler: z.array(Permission),
});
export type PermissionTemplate = z.infer<typeof PermissionTemplate>;
export const PermissionTemplateParams = z.object({ id: z.uuid() });
export const PermissionTemplateCreate = z.object({
  ad: z.string().trim().min(1).max(100),
  aciklama: z.string().max(500).nullable().default(null),
  yetkiler: z.array(Permission).max(PERMISSIONS.length),
});
export const PermissionTemplateUpdate = PermissionTemplateCreate.partial();

export const PermissionAssignment = z.object({
  id: z.uuid(),
  employee_id: z.uuid(),
  sablon_id: z.uuid().nullable(),
  yetki: Permission.nullable(),
  /** null: şirket geneli. */
  birim: Ref.nullable(),
  veren: Ref.nullable(),
  zaman: z.iso.datetime({ offset: true }),
});
export type PermissionAssignment = z.infer<typeof PermissionAssignment>;
export const PermissionAssignmentParams = z.object({ id: z.uuid() });
export const PermissionAssignmentCreate = z
  .object({
    employee_id: z.uuid(),
    sablon_id: z.uuid().optional(),
    yetki: Permission.optional(),
    /** null: şirket geneli. */
    birim_id: z.uuid().nullable(),
  })
  .refine((o) => (o.sablon_id === undefined) !== (o.yetki === undefined), "Şablon ya da tek bir yetki verilmeli");

export const PermissionRevokeSet = z.object({
  employee_id: z.uuid(),
  yetki: Permission,
  /** true: yetki kişiden kaldırılır (şablondan gelse bile); false: kaldırma geri alınır. */
  kaldirildi: z.boolean(),
});

export const PermissionsResponse = z.object({
  sablonlar: z.array(PermissionTemplate),
  /** Yalnızca isteyenin YETKI_VER kapsamındaki kişilerin atamaları. */
  atamalar: z.array(PermissionAssignment),
  kaldirilanlar: z.array(z.object({ employee_id: z.uuid(), yetki: Permission })),
});
export type PermissionsResponse = z.infer<typeof PermissionsResponse>;

export const EmployeePermissionsResponse = z.object({ employee_id: z.uuid(), genel_mudur: z.boolean(), yetkiler: z.array(PermissionScope) });

/**
 * GET /manage/audit — denetim kaydı (yönetim değişiklikleri, onaylar, rapor çıktıları). Kayıtlar kişisel
 * veri içerdiği için yalnızca genel müdür ve şirket geneli İK görür. En yeniden eskiye; `once` ile sayfalanır.
 */
export const AuditQuery = z.object({
  from: z.iso.date().optional(),
  to: z.iso.date().optional(),
  /** İşlem kodu (ör. PERSONEL_EKLE). */
  islem: z.string().regex(/^[A-Z_]{2,60}$/).optional(),
  /** Yapan ya da hedef olan kişi. */
  kisi: z.uuid().optional(),
  /** Bu kimlikten eski kayıtlar (sonraki sayfa). */
  once: z.coerce.number().int().positive().optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});
export const AuditEntry = z.object({
  id: z.number().int(),
  zaman: z.iso.datetime({ offset: true }),
  yapan: Ref.extend({ crm_personel_id: z.string().nullable() }),
  islem: z.string(),
  hedef: z.string(),
  /** İşlemin ilgili olduğu kişi: hedef kişiyse (employee:<id>) ya da ayrıntıdaki çalışan (izin, düzeltme kararı). */
  hedef_kisi: Ref.nullable(),
  ayrinti: z.unknown(),
});
export const AuditResponse = z.object({
  kayitlar: z.array(AuditEntry),
  /** Sonraki sayfa için `once` değeri; yoksa son sayfa. */
  sonraki: z.number().int().nullable(),
  /** Filtre için kayıtlarda geçen işlem kodları. */
  islemler: z.array(z.string()),
});
export type AuditResponse = z.infer<typeof AuditResponse>;
