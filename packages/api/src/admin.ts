import { z } from "zod";

/**
 * Yönetim uçları (CRM, sistem yöneticisi rolü). Şartname v2 → Roller → Sistem yöneticisi:
 * "kişi verisine erişim yok; yalnızca ayarlar, cihazlar ve sistem sağlığı". Her değişiklik
 * denetim kaydına (audit_log) yazılır.
 */

const Timestamp = z.iso.datetime({ offset: true });
const LocalTime = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "SS:DD biçiminde olmalı");
const Mac = z.string().regex(/^([0-9a-f]{2}:){5}[0-9a-f]{2}$/i, "aa:bb:cc:dd:ee:ff biçiminde olmalı");

export const AdminDevice = z.object({
  id: z.uuid(),
  sahip: z.object({ crm_personel_id: z.string(), ad_soyad: z.string().nullable() }),
  platform: z.enum(["windows", "macos", "linux"]),
  sahiplik: z.enum(["SIRKET", "KISISEL"]),
  cihaz_adi: z.string().nullable(),
  ofis_kodu: z.string().nullable(),
  kayit_zamani: Timestamp,
  sertifika_bitis: Timestamp.nullable(),
  aktif: z.boolean(),
  /** ETKIN | DEVRE_DISI (yeniden etkinleştirilebilir) | SILINDI (kalıcı; cihazdaki SyncHUB kimliği silinir). */
  durum: z.enum(["ETKIN", "DEVRE_DISI", "SILINDI"]),
  devre_disi_zamani: Timestamp.nullable(),
  devre_disi_gerekce: z.string().nullable(),
  silinme_zamani: Timestamp.nullable(),
  silinme_gerekce: z.string().nullable(),
  /**
   * Devre dışı bırakma ya da silme komutunun cihaza ulaştığı an (ajan bir sonraki bağlantısında öğrenir);
   * null ise cihaz komuttan sonra henüz bağlanmadı.
   */
  komut_iletildi: Timestamp.nullable(),
  /** Cihazın kimliği doğrulanmış son bağlantısı (dakika duyarlığında). */
  son_baglanti: Timestamp.nullable(),
  /** Cihazdaki ajanın bildirdiği sürüm (ör. "0.1.523"); henüz bildirmediyse null. */
  ajan_surumu: z.string().nullable(),
});
export const AdminDevicesResponse = z.object({
  cihazlar: z.array(AdminDevice),
  /** Paket deposundaki en son Windows ajanı sürümü (otomatik güncelleme bunu kurar); depo yoksa null. */
  son_windows_surumu: z.string().nullable(),
});
export const AdminDeviceParams = z.object({ id: z.uuid() });
export const DisableDeviceRequest = z.object({ gerekce: z.string().trim().min(3).max(300) });
/** POST /admin/devices/{id}/delete — cihazı kalıcı olarak siler (geri alınamaz). */
export const DeleteDeviceRequest = z.object({ gerekce: z.string().trim().min(3).max(300) });

export const AdminOffice = z.object({
  kod: z.string().min(1).max(50),
  ad: z.string().min(1).max(200),
  tur: z.enum(["OFIS", "YURT_DISI"]),
  /** Varsayılan ağ geçidinin MAC adresleri (ofis doğrulaması). */
  ag_gecidi_maclari: z.array(Mac).max(20),
  ogle_baslangic: LocalTime.nullable(),
  ogle_bitis: LocalTime.nullable(),
  saat_dilimi: z.string().min(1).max(100),
  /** Ofis müdürünün CRM personel numarası; yoksa null. */
  mudur_crm_personel_id: z.string().min(1).max(100).nullable(),
});
export type AdminOffice = z.infer<typeof AdminOffice>;
export const AdminOfficesResponse = z.object({ ofisler: z.array(AdminOffice) });
export const AdminOfficeParams = z.object({ kod: z.string().min(1).max(50) });
export const AdminOfficeUpsert = AdminOffice.omit({ kod: true });

/** İsteyen kişinin bilgisayarının son 15 dakikada bildirdiği ağ geçidi (kendi verisi). */
export const CurrentNetwork = z.object({ mac: Mac, zaman: Timestamp });
export const MyNetworkResponse = z.object({ benim: CurrentNetwork.nullable() });

/** Ofis kartına eklenebilecek ağ geçitleri (ofis listesinde olmayanlar). */
export const OfficeNetworkSuggestions = z.object({
  benim: CurrentNetwork.nullable(),
  /** Son 30 günde bu ofisin en az 3 farklı çalışanının bağlandığı ağ geçitleri; kişi adı yok, yalnızca sayı. */
  oneriler: z.array(z.object({ mac: Mac, kisi_sayisi: z.number().int(), gun_sayisi: z.number().int(), son_gun: z.iso.date() })),
  /** Öneri için gereken en az farklı çalışan sayısı. */
  esik: z.number().int(),
});

/** Sistem sağlığı alarmları (şartname v2 → Operasyon → İzleme). */
export const SYSTEM_ALARM_TYPES = ["OFIS_SESSIZ", "DEPO_DOLULUK", "YEDEK", "VIRUS_TARAYICI"] as const;
export const SystemAlarm = z.object({
  id: z.number().int(),
  /**
   * OFIS_SESSIZ: mesai içinde 15 dakikadır ofisten olay gelmiyor; DEPO_DOLULUK: ek deposu %80'i geçti;
   * YEDEK: 26 saattir başarılı günlük yedek yok ya da son yedek başarısız; VIRUS_TARAYICI: ClamAV 5 dakikadır
   * yanıt vermiyor (ek yüklemeleri reddedilir).
   */
  tur: z.enum(SYSTEM_ALARM_TYPES),
  /** Ofis kodu, "ekler", "gunluk" ya da "clamav". */
  hedef: z.string(),
  baslangic: Timestamp,
  /** Kapanış zamanı; açık alarmda null. */
  bitis: Timestamp.nullable(),
  /** Kişi verisi içermez: beklenen çalışan sayısı, son olay zamanı, doluluk oranı gibi. */
  ayrinti: z.record(z.string(), z.union([z.string(), z.number(), z.null()])),
});

/** GET /admin/health — sistem yöneticisinin sağlık özeti. Kişi bazında veri yoktur; yalnızca sayılar. */
/** Kurulum hazırlığı: eksik ayar ya da kayıt, sonuçlarıyla birlikte (kişi verisi yok; ofis kodları, sayılar). */
export const READINESS_CHECKS = ["ALARM_EPOSTA", "VIRUS_TARAMASI", "YEDEK", "OFIS_AGI", "CIHAZSIZ_CALISAN", "TATIL_TAKVIMI"] as const;
export const ReadinessItem = z.object({
  kod: z.enum(READINESS_CHECKS),
  durum: z.enum(["TAMAM", "UYARI", "EKSIK"]),
  /** Ne eksik ve etkisi ne; TAMAM'da kısa durum. */
  mesaj: z.string(),
  /**
   * Etkilenenler: ofis kodu ("ofissiz" ofisi olmayanlar), ülke ve yıl; sayı varsa kaç kişi. TATIL_TAKVIMI'nde
   * "TR 2026" onaylanmamış takvim, "TR 2028 dini bayramlar" dini bayram tarihleri hazır gelmeyen ve İK'nın da
   * girmediği yıl.
   */
  hedefler: z.array(z.object({ ad: z.string(), sayi: z.number().int().nullable() })),
});
export type ReadinessItem = z.infer<typeof ReadinessItem>;

export const AdminHealthResponse = z.object({
  olcum_zamani: Timestamp,
  /** Kurulum hazırlık listesi: önce EKSIK, sonra UYARI, sonra TAMAM. */
  hazirlik: z.array(ReadinessItem),
  alarmlar: z.object({
    acik: z.array(SystemAlarm),
    /** Son 30 günde kapanan alarmlar (en yeni önce, en fazla 50). */
    kapanan: z.array(SystemAlarm),
  }),
  /** Bu sunucu örneğinin son 60 dakikası (süreç yeniden başlayınca sıfırlanır). */
  api: z.object({
    istek: z.number().int(),
    sunucu_hatasi: z.number().int(),
    /** 5xx yanıtların oranı; istek yoksa null. */
    hata_orani: z.number().nullable(),
  }),
  /** Son 24 saat, çalışanın mesai saatleri içinde. */
  ajan: z.object({
    /** Oturum açıkken 15 dakikadan uzun süre olay gelmeyen aralık sayısı. */
    heartbeat_kesintisi: z.number().int(),
    kesinti_olan_cihaz: z.number().int(),
    /** AGENT_STOP olayı sayısı. */
    ajan_durdurma: z.number().int(),
  }),
  kuyruk: z.object({
    /** Kapanmış ama henüz yeniden hesaplanmamış gün sayısı. */
    bekleyen_gun: z.number().int(),
    /** En eski bekleyen günün kuyrukta geçirdiği süre (sn); kuyruk boşsa null. */
    en_eski_bekleme_sn: z.number().int().nullable(),
  }),
  imha: z.object({
    /** Onaylanmış, imha görevlisinin uygulamasını bekleyen dosya imha emirleri. */
    bekleyen_emir: z.number().int(),
    en_eski_emir: Timestamp.nullable(),
    son_tamamlanan: Timestamp.nullable(),
    /** Ayrılışının üzerinden 6 yıl geçmiş, aylık kişi imhasını bekleyen çalışan sayısı. */
    suresi_dolan_kisi: z.number().int(),
    /** Son kişi imhasının zamanı. */
    son_kisi_imhasi: Timestamp.nullable(),
  }),
  /** Günlük şifreli yedek (README → Yedekleme). */
  yedek: z.object({
    son_basarili: Timestamp.nullable(),
    son_deneme: Timestamp.nullable(),
    son_durum: z.enum(["BASARILI", "HATALI"]).nullable(),
  }),
  depo: z.object({
    kullanilan_bayt: z.number().int(),
    kota_bayt: z.number().int(),
    oran: z.number(),
  }),
  /** Hata kaydı (Sistem → Hatalar): uygulamanın kendiliğinden topladığı hatalar. */
  hatalar: z.object({
    /** Son 24 saatte görülen hata ve uyarı sayısı (tekrarlar dahil). */
    son_24_saat: z.number().int(),
    /** Çözüldü işaretlenmemiş (ya da yeniden çıkmış) hata grubu sayısı. */
    acik_grup: z.number().int(),
    /** Son 24 saatte çöken (COKME) süreç kaydı sayısı. */
    cokme_24_saat: z.number().int(),
  }),
});

/**
 * Günlük mühürler (kurcalanmazlık kanıtı, sunucu `src/evidence/seal.ts`). Her UTC günü o gün yazılan ajan
 * olayları, denetim kaydı satırları ve ekler özetlenip önceki güne zincirlenir; TSA tanımlıysa RFC 3161
 * zaman damgası alınır. Yanıtta kişi verisi yoktur: farklar yalnızca türe ve duruma göre sayılır (kişi
 * ayrıntısı sunucudaki `evidence-verify` aracıyla görülür).
 */
export const EVIDENCE_LINE_TYPES = ["olay", "denetim", "ek"] as const;
export const EVIDENCE_DIFF_STATES = ["DEGISMIS", "EKSIK", "IMHA", "FAZLA"] as const;
export const EvidenceSeal = z.object({
  gun: z.iso.date(),
  kok: z.string().length(64),
  olay_sayisi: z.number().int(),
  denetim_sayisi: z.number().int(),
  ek_sayisi: z.number().int(),
  olusturma: Timestamp,
  damga_zamani: Timestamp.nullable(),
  damga_kaynagi: z.string().nullable(),
  /** `dogrula=true` ile: doğrulama sonucu. */
  dogrulama: z
    .object({
      /** Kurcalanma belirtisi yok (imha edilen kişilerin satırları dışında). */
      tamam: z.boolean(),
      zincir: z.boolean(),
      kok_tutarli: z.boolean(),
      damga: z.enum(["YOK", "GECERLI", "GECERSIZ"]),
      damga_hatasi: z.string().optional(),
      /** Kök sertifika (TSA_CA_FILE) verildiyse damganın zinciri de doğrulandı. */
      damga_zinciri: z.boolean(),
      farklar: z.array(z.object({ tur: z.enum(EVIDENCE_LINE_TYPES), durum: z.enum(EVIDENCE_DIFF_STATES), sayi: z.number().int() })),
    })
    .optional(),
});
export const EvidenceSealsQuery = z
  .object({
    from: z.iso.date(),
    to: z.iso.date(),
    dogrula: z
      .enum(["true", "false"])
      .default("false")
      .transform((v) => v === "true"),
  })
  .refine((q) => q.from <= q.to, { message: "from, to'dan sonra olamaz" })
  .refine((q) => (Date.parse(q.to) - Date.parse(q.from)) / 86_400_000 <= 366, { message: "aralık en fazla 366 gün" });
export const EvidenceSealsResponse = z.object({
  muhurler: z.array(EvidenceSeal),
  /** Zaman damgası sunucusu tanımlı mı (TSA_URL). */
  tsa: z.boolean(),
});
export const EvidenceSealParams = z.object({ gun: z.iso.date() });
