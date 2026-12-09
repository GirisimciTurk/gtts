import { z } from "zod";

/**
 * Ajanın gönderdiği olay türleri (şartname v2 → Masaüstü ajanı → Toplanan olaylar).
 * Zamanlayıcı, toplantı ve sınıflandırma olayları burada değil, kendi uç noktalarındadır.
 */
export const AGENT_EVENT_TYPES = [
  "LOGON",
  "LOGOFF",
  "LOCK",
  "UNLOCK",
  "SLEEP",
  "WAKE",
  "IDLE_START",
  "IDLE_END",
  "HEARTBEAT",
  "AGENT_STOP",
] as const;
export const AgentEventType = z.enum(AGENT_EVENT_TYPES);
export type AgentEventType = z.infer<typeof AgentEventType>;

/** ISO 8601, saat dilimi ofsetli zaman damgası (ör. 2026-12-01T08:47:12+03:00). */
const Timestamp = z.iso.datetime({ offset: true });

/**
 * Bilgisayarın açılış sayacı: açılıştan beri geçen süre (ms, uyku dahil; kullanıcı değiştiremez) ve ajanın
 * o çalışmasının kimliği (yeniden başlatmada sayaç sıfırlanır). Olayda ve gönderimde aynı çalışmanın sayacı
 * varsa sunucu olayın gerçek zamanını bilgisayar saatinden bağımsız hesaplar.
 */
export const AgentCounter = z.object({
  calisma: z.uuid(),
  ms: z.number().int().nonnegative(),
});
export type AgentCounter = z.infer<typeof AgentCounter>;

export const AgentEvent = z.object({
  /** İstemcinin ürettiği kimlik; tekrar gönderimde çift kaydı önler. */
  event_uuid: z.uuid(),
  tip: AgentEventType,
  cihaz_zamani: Timestamp,
  /** Olay anındaki açılış sayacı (eski ajanlar göndermez). */
  sayac: AgentCounter.optional(),
});
export type AgentEvent = z.infer<typeof AgentEvent>;

/** Varsayılan ağ geçidinin MAC adresi (ofis doğrulaması). Wi-Fi BSSID gönderilmez. */
const MacAddress = z
  .string()
  .regex(/^([0-9a-f]{2}:){5}[0-9a-f]{2}$/i, "MAC adresi aa:bb:cc:dd:ee:ff biçiminde olmalı");

export const AGENT_EVENTS_MAX_BATCH = 500;
/** Kabul edilen en eski olay: gönderim anından 14 gün önce (daha uzun çevrimdışı kalan cihazın eski olayları atlanır). */
export const AGENT_EVENT_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;
/** Kabul edilen en ileri olay: sunucu saatinden 10 dakika sonra. */
export const AGENT_EVENT_MAX_AHEAD_MS = 10 * 60 * 1000;

export const AgentEventsRequest = z.object({
  device_id: z.uuid(),
  /** Gönderim anında cihazın saati; saat sapması bununla ölçülür. */
  gonderim_zamani: Timestamp,
  /** Gönderim anındaki açılış sayacı; olayların gerçek zamanı bununla hesaplanır. */
  sayac: AgentCounter.optional(),
  /** Kişisel cihazda mesai dışında gönderilmez. */
  ag_gecidi_mac: MacAddress.optional(),
  /**
   * Her öğe bir AgentEvent'tir ({ event_uuid, tip, cihaz_zamani }). Olaylar tek tek doğrulanır: biçimi
   * geçersiz ya da zamanı kabul aralığı (son 14 gün – 10 dakika ileri) dışında olan olay kaydedilmez,
   * yanıtın `atlanan` listesinde nedeniyle döner; geçerli olaylar yine kaydedilir.
   */
  events: z.array(z.unknown()).min(1).max(AGENT_EVENTS_MAX_BATCH),
});
export type AgentEventsRequest = z.infer<typeof AgentEventsRequest>;

export const ClassifyInterval = z.object({
  baslangic: Timestamp,
  bitis: Timestamp,
});

export const AgentEventsResponse = z.object({
  /** Yeni kaydedilen olay sayısı. */
  kabul: z.number().int().nonnegative(),
  /** Daha önce alınmış (tekrar gönderilmiş) olay sayısı. */
  tekrar: z.number().int().nonnegative(),
  /** Gönderimdeki cihaz saati sunucudan 2 dakikadan fazla sapmış mı. */
  saat_sapmasi: z.boolean(),
  /** Ajanın mola penceresi açması gereken aralıklar. */
  siniflandir: z.array(ClassifyInterval),
  /** Kişisel cihazda toplama penceresi dışında kalıp kaydedilmeyen olay sayısı. */
  yok_sayilan: z.number().int().nonnegative(),
  /**
   * Ajanın açması gereken pencereler. PLAN: günün ilk açılışı, plan girilmemiş. RAPOR (rapor
   * onaylanmamışsa): mesai bitişinden sonra 15 dk'dan uzun kilitten dönüş ya da plan girilmiş günde
   * mesai bitişinden 30 dk sonraki ilk HEARTBEAT (kilitlemeden çalışmayı sürdüren için). Mesai bitişi
   * olmayan çalışana RAPOR gelmez. Tatil, izin ve hafta tatilinde gelmez. Kararı sunucu verir; ajan
   * kural içermez.
   */
  pencereler: z.array(z.object({ tur: z.enum(["PLAN", "RAPOR"]), tarih: z.iso.date() })),
  /**
   * Kaydedilmeyen olaylar ve nedenleri (biçim geçersiz, 14 günden eski ya da 10 dakikadan fazla ileride).
   * Yalnızca atlanan olay varsa gelir. `event_uuid` okunamadıysa null.
   */
  atlanan: z.array(z.object({ event_uuid: z.string().nullable(), neden: z.string() })).optional(),
});
export type AgentEventsResponse = z.infer<typeof AgentEventsResponse>;

/** Saat sapması eşiği (ms): 2 dakika. */
export const CLOCK_SKEW_THRESHOLD_MS = 2 * 60 * 1000;

export const DEVICE_PLATFORMS = ["windows", "macos", "linux"] as const;
export const DEVICE_OWNERSHIP = ["SIRKET", "KISISEL"] as const;

/**
 * POST /agent/register — cihaz akışıyla giriş yapan ajanın cihazını kaydeder.
 * Ajan anahtar çiftini kendisi üretir (ECDSA P-256) ve yalnızca CSR gönderir.
 */
export const AgentRegisterRequest = z.object({
  /** PEM biçiminde PKCS#10 sertifika isteği. */
  csr: z.string().min(100).max(8000),
  platform: z.enum(DEVICE_PLATFORMS),
  /** Şirket cihazı ya da çalışanın kişisel cihazı (kişisel cihaz modu). */
  sahiplik: z.enum(DEVICE_OWNERSHIP),
  /** Bilgisayar adı; yalnızca yönetim ekranında cihazı tanımak için. */
  cihaz_adi: z.string().min(1).max(100).optional(),
});
export type AgentRegisterRequest = z.infer<typeof AgentRegisterRequest>;

export const AgentRegisterResponse = z.object({
  device_id: z.uuid(),
  /** PEM biçiminde cihaz sertifikası (istemci kimlik doğrulaması için). */
  sertifika: z.string(),
  /** Cihaz CA'sının sertifikası. */
  ca_sertifikasi: z.string(),
  gecerlilik_bitis: Timestamp,
  /** Cihazın bağlandığı ofis (personel kartından); yoksa null. */
  ofis_id: z.number().int().nullable(),
});
export type AgentRegisterResponse = z.infer<typeof AgentRegisterResponse>;

const LocalTime = z.string().regex(/^\d{2}:\d{2}$/, "SS:DD biçiminde olmalı");
const LocalRange = z.object({ baslangic: LocalTime, bitis: LocalTime });

/** GET /agent/config — ajanın çalışma ayarları. Ajan saatte bir ve her açılışta çeker. */
export const AgentConfigResponse = z.object({
  /** Boşta eşiği (sn): bu kadar girdi yoksa IDLE_START. Birim bazında değişebilir; varsayılan 900. */
  bosta_esigi_sn: z.number().int(),
  /** Aktifken HEARTBEAT aralığı (sn). */
  heartbeat_sn: z.number().int(),
  saat_dilimi: z.string(),
  /** Personel kartındaki mesai saatleri (çalışanın yerel saatiyle); yoksa null. */
  mesai: LocalRange.nullable(),
  /** ISO günleri: 1 = Pazartesi … 7 = Pazar. */
  calisma_gunleri: z.array(z.number().int().min(1).max(7)),
  /** Ofisin öğle arası penceresi (ofisin yerel saatiyle); yoksa null. */
  ogle_arasi: LocalRange.nullable(),
  sahiplik: z.enum(DEVICE_OWNERSHIP),
  /**
   * Olay toplanabilecek aralıklar (dün – 3 gün sonrası), her cihaz için: mesai dışında izlenmez. Ajan bu
   * aralıkların dışında olay toplamaz ve ağ geçidi MAC adresini okumaz; sunucu dışarıda kalan olayı kaydetmez.
   * null yalnızca eski sunucularda (9 Aralık 2026 öncesi şirket cihazı: sınır yok).
   */
  toplama_pencereleri: z.array(ClassifyInterval).nullable(),
  /**
   * Mesai pencereleri (dün – 3 gün sonrası), her cihaz için: iş günlerinde mesai başlangıcından 1 saat önce
   * ile bitişinden 2 saat sonrası; "Güne başla" ve "Günü kapat" dahil, akşam raporu onaylanınca o anda biter.
   * Bu aralıklarda tepsi menüsünde "Çıkış" yoktur ve kapatılan tepsi yeniden açılır (Windows'ta ajan
   * servisi açar). Toplama pencereleriyle aynıdır.
   */
  mesai_pencereleri: z.array(ClassifyInterval),
  /** Bu ana kadar yeniden çekilmezse kişisel cihaz toplamayı durdurur. */
  gecerlilik_bitis: Timestamp,
  /**
   * Windows ajanı için en son sürüm: ajan kendi sürümünden yeniyse MSI'ı `yol`dan (sunucunun kök adresine
   * göre) indirir, SHA-256 özetini doğrular ve sessizce kurar. Linux'ta güncelleme paket deposundan gelir;
   * orada ve sürüm bilgisi yokken null.
   */
  guncelleme: z.object({ surum: z.string(), yol: z.string(), sha256: z.string() }).nullable(),
});
export type AgentConfigResponse = z.infer<typeof AgentConfigResponse>;

/**
 * PUT /agent/device/ownership — çalışan bu bilgisayarın şirket bilgisayarı mı kişisel bilgisayar mı olduğunu
 * masaüstü uygulamasından (Hesabım) belirtir. 9 Aralık 2026'dan beri iki türde de kayıt yalnızca mesai
 * pencerelerinde tutulur; sahiplik bir etikettir. Değişiklik denetim kaydına yazılır (CIHAZ_SAHIPLIK).
 */
export const DeviceOwnershipRequest = z.object({ sahiplik: z.enum(DEVICE_OWNERSHIP) });
export const DeviceOwnershipResponse = z.object({
  sahiplik: z.enum(DEVICE_OWNERSHIP),
  /** false: zaten bu sahiplikteydi. */
  degisti: z.boolean(),
});

// ───────────── Çalışan girdileri (tepsi menüsü ve pencereler) ─────────────

/** Ajanın kaydettiği her girdi istemcinin ürettiği bir kimlik taşır; tekrar gönderimde çift kayıt olmaz. */
export const InputAck = z.object({
  /** false: bu kimlikle daha önce kaydedilmişti. */
  kaydedildi: z.boolean(),
});

/** Mola penceresindeki seçenekler (şartname v2 → Mola sınıflandırma penceresi). */
export const CLASSIFY_CHOICES = ["MOLA", "TOPLANTI", "TELEFON", "BILGISAYAR_DISI", "DIGER"] as const;

/** POST /agent/classify — bir boşta kalma ya da kilit aralığını sınıflandırır. */
export const ClassifyRequest = z.object({
  event_uuid: z.uuid(),
  baslangic: Timestamp,
  bitis: Timestamp,
  secim: z.enum(CLASSIFY_CHOICES),
  /** "Diğer" için isteğe bağlı not. */
  not_metni: z.string().max(500).optional(),
});

/** PUT /agent/timer — "Şu an üzerinde çalıştığım görev"; task_id null ise zamanlayıcı durur. */
export const TimerRequest = z.object({
  event_uuid: z.uuid(),
  task_id: z.uuid().nullable(),
  cihaz_zamani: Timestamp,
});

/** POST /agent/meeting — "Toplantıya giriyorum" / "Toplantı bitti". */
export const MeetingRequest = z.discriminatedUnion("islem", [
  z.object({
    islem: z.literal("BASLAT"),
    /** İstemcinin ürettiği toplantı kimliği; BITIR aynı kimlikle gönderilir. */
    toplanti_id: z.uuid(),
    zaman: Timestamp,
    /** Önerilecek katılımcılar (employee_id); onaylarlarsa onların kaydına da işlenir. */
    katilimcilar: z.array(z.uuid()).max(30).default([]),
    proje_id: z.uuid().optional(),
    crm_musteri_id: z.string().max(100).optional(),
  }),
  z.object({
    islem: z.literal("BITIR"),
    toplanti_id: z.uuid(),
    zaman: Timestamp,
  }),
]);

export const MeetingResponse = z.object({
  toplanti_id: z.uuid(),
  baslangic: Timestamp,
  /** null: toplantı açık (bitirilmezse 2 saat sonra bitmiş sayılır). */
  bitis: Timestamp.nullable(),
  /** Bu istekle öneri gönderilen katılımcı sayısı. */
  oneri_gonderilen: z.number().int().nonnegative(),
});

/** GET /agent/meeting/suggestions — başkasının bu çalışanı katılımcı olarak eklediği toplantılar. */
export const MeetingSuggestion = z.object({
  oneri_id: z.uuid(),
  toplanti_id: z.uuid(),
  baslangic: Timestamp,
  bitis: Timestamp.nullable(),
  duzenleyen: z.object({ employee_id: z.uuid(), ad_soyad: z.string().nullable() }),
});
export const MeetingSuggestionsResponse = z.object({ oneriler: z.array(MeetingSuggestion) });

export const MeetingSuggestionDecision = z.object({ karar: z.enum(["KABUL", "RED"]) });
export const SuggestionParams = z.object({ id: z.uuid() });

/** GET /agent/people — toplantı katılımcısı seçmek için şirketteki aktif çalışanlar. */
export const PeopleResponse = z.object({
  kisiler: z.array(z.object({ employee_id: z.uuid(), ad_soyad: z.string().nullable(), eposta: z.string().nullable() })),
});

export const TASK_KINDS = ["GELISTIRME", "DESTEK", "SATIS", "YONETIM", "EGITIM"] as const;

export const AgentTask = z.object({
  id: z.uuid(),
  baslik: z.string(),
  proje_id: z.uuid().nullable(),
  crm_musteri_id: z.string().nullable(),
  is_turu: z.enum(TASK_KINDS).nullable(),
  /** Görevi başkası (yönetici zinciri) atadıysa true: "X tarafından atandı". */
  atandi: z.boolean(),
  /**
   * Çalışan görevi kendisi açtı (atandi'nin tersi): yeniden adlandırılabilir ve iptal edilebilir
   * (PATCH /agent/tasks/{id}, PATCH /me/tasks/{id}). Yöneticinin atadığı görevde false.
   */
  kendi: z.boolean(),
  atayan: z.object({ employee_id: z.uuid(), ad_soyad: z.string().nullable() }).nullable(),
  olusturma_zamani: Timestamp,
});

export type AgentTask = z.infer<typeof AgentTask>;

export const OwnTaskParams = z.object({ id: z.uuid() });

/**
 * PATCH /agent/tasks/{id}, PATCH /me/tasks/{id} — çalışan kendi açtığı görevi yeniden adlandırır ya da
 * iptal eder (yöneticinin atadığı görevde 403). İptal edilen görev açık listelerden ve bugünün planından
 * kalkar (bugün yapıldı işaretlenmişse planda kalır); üzerinde çalışan zamanlayıcı durur; geçmiş plan,
 * rapor ve sürelerde kalır. Tamamlanmış görev iptal edilemez (409). Yanıt güncel görevdir (AgentTask).
 */
export const OwnTaskUpdate = z
  .object({
    baslik: z.string().trim().min(1).max(200).optional(),
    iptal: z.literal(true).optional(),
  })
  .refine((b) => b.baslik !== undefined || b.iptal !== undefined, "baslik ya da iptal verilmeli");

/**
 * GET /agent/meeting — "Toplantıya giriyorum" ile açılıp henüz bitirilmemiş toplantı (masaüstü yeniden
 * açılınca "Toplantı bitti" düğmesini gösterebilsin). Bitirilmeyen toplantı başlangıcından 2 saat sonra
 * bitmiş sayılır; o zaman null döner.
 */
export const OpenMeetingResponse = z.object({
  toplanti: z
    .object({
      id: z.uuid(),
      baslangic: Timestamp,
      /** Önerilen ve reddetmemiş katılımcı sayısı (düzenleyen hariç). */
      katilimci_sayisi: z.number().int().nonnegative(),
    })
    .nullable(),
});

/** GET /agent/tasks — kişiye atanmış açık görevler; yöneticinin atadıkları en üstte. */
export const AgentTasksResponse = z.object({ gorevler: z.array(AgentTask) });

/** POST /agent/tasks — çalışan kendine görev açar; yalnızca başlık yeterlidir. */
export const AgentTaskCreate = z.object({
  /** İstemcinin ürettiği görev kimliği (tekrar gönderimde çift görev açılmaz). */
  id: z.uuid(),
  baslik: z.string().trim().min(1).max(200),
  /** Çalışanın ekibinin proje listesinden. */
  proje_id: z.uuid().optional(),
  crm_musteri_id: z.string().max(100).optional(),
  is_turu: z.enum(TASK_KINDS).optional(),
});

/** POST /agent/renew — sertifika yenileme (mevcut sertifikayla, yeni anahtar çiftinin CSR'si). */
export const AgentRenewRequest = z.object({ csr: z.string().min(100).max(8000) });
