import { z } from "zod";

const Timestamp = z.iso.datetime({ offset: true });

/** Kişinin kendi cihazlarından biri. */
export const AccountDevice = z.object({
  id: z.uuid(),
  cihaz_adi: z.string().nullable(),
  platform: z.enum(["windows", "macos", "linux"]),
  sahiplik: z.enum(["SIRKET", "KISISEL"]),
  /** SILINDI: yönetici kaydı sildi; DEVRE_DISI: yönetici kayıt almayı durdurdu. */
  durum: z.enum(["AKTIF", "DEVRE_DISI", "SILINDI"]),
  kayit_zamani: Timestamp,
  /** Cihazın kimliği doğrulanmış son bağlantısı (dakika duyarlığında). */
  son_baglanti: Timestamp.nullable(),
});
export type AccountDevice = z.infer<typeof AccountDevice>;

/**
 * GET /me/account ve GET /agent/account — kişinin kendi hesabı: kim olarak kayıtlı olduğu, ofisi ve
 * birimleri, kayıtlı cihazları ve sunucunun son gördüğü ağı. Kişi yalnızca kendi bilgisini görür.
 */
export const AccountResponse = z.object({
  employee_id: z.uuid(),
  /** Personel numarası (giriş hesabı). */
  crm_personel_id: z.string(),
  ad_soyad: z.string().nullable(),
  eposta: z.string().nullable(),
  ofis: z.object({ kod: z.string().nullable(), ad: z.string() }).nullable(),
  /** Bugün üyesi olduğu birimler. */
  birimler: z.array(z.object({ ad: z.string() })),
  cihazlar: z.array(AccountDevice),
  /**
   * Ajanın son 15 dakikada bildirdiği ağ geçidinin (modem/yönlendirici) MAC adresi ve bunun kişinin ofis
   * ağı olup olmadığı (ofisin kayıtlı ağı yoksa null). Bildirim yoksa null. Bilgisayarın kendi MAC ve IP
   * adresleri sunucuya gönderilmez; masaüstü uygulaması onları bilgisayardan okuyup gösterir.
   */
  ag: z.object({ ag_gecidi_mac: z.string(), ofis_agi: z.boolean().nullable(), zaman: Timestamp }).nullable(),
  /**
   * İsteğin geldiği IP adresi, sunucunun gördüğü haliyle: ev/ofis internetinin dış adresi ya da mobil
   * operatörün adresi (bilgisayarın yerel ağdaki adresi değil). Saklanmaz, yalnızca yanıtta döner.
   */
  baglanti_ip: z.string().nullable(),
  /** Yalnızca /agent/account: isteği yapan cihazın kimliği. */
  bu_cihaz: z.uuid().nullable(),
  /**
   * Kişinin web hesabının adresi (sunucu ayarı WEB_PANEL_URL: şirketin CRM'i ya da deneme paneli);
   * masaüstü penceresi buraya bir bağlantı koyar. Tanımlı değilse null.
   */
  web_panel: z.url().nullable(),
});
export type AccountResponse = z.infer<typeof AccountResponse>;

/**
 * GET /me/export — "Verilerimi indir" (KVKK m.11). Kişinin özne olduğu bütün kayıtlar; satırlar veritabanındaki
 * hâliyle (sütun adları Türkçe). Başkaları hakkındaki işlemler ve teknik sütunlar (anahtar, parmak izi) yoktur.
 */
export const PersonalDataExport = z.object({
  bicim: z.literal("gtts-kisisel-veri/1"),
  olusturma: Timestamp,
  aciklama: z.string(),
  kisi: z.record(z.string(), z.unknown()),
  bolumler: z.array(
    z.object({
      ad: z.string(),
      aciklama: z.string(),
      satirlar: z.array(z.record(z.string(), z.unknown())),
    }),
  ),
});
export type PersonalDataExport = z.infer<typeof PersonalDataExport>;
