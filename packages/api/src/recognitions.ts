import { z } from "zod";

/**
 * Takdir jetonları ve kupalar (SynergyHub). Her çalışan haftada HAFTALIK_JETON jeton harcar; her jeton bir iş
 * arkadaşına gerekçeli bir kupadır. Hafta verenin saat dilimiyle pazartesi başlar. Bir kişiye haftada en
 * fazla KISI_BASI_HAFTALIK kupa verilir. Kupalar şirket içi akışta herkese görünür; İK uygunsuz olanı
 * gerekçesiyle gizler (puanlardan düşer, verenin hakkı geri gelmez).
 */
export const HAFTALIK_JETON = 5;
export const KISI_BASI_HAFTALIK = 2;

/** A cup from a colleague has no kind; the giver picks one of these points. */
export const KISI_KUPA_PUANLARI = [10, 15, 20] as const;
/** Desktop apps released before 15 Dec 2026 send a kind instead of points. */
export const ESKI_KUPA_PUANI = { SORUN_COZME: 10, INOVASYON: 15, KRIZ: 20 } as const;
/** Sistemin verdiği kupalar (Soru Sor, Haftanın Merak Sorusu, kahve eşleştirici, Açık Görev Pazarı). */
export const SISTEM_KUPALARI = ["BILGELIK", "MERAK", "SINERJI", "ACIK_GOREV"] as const;
export const KUPALAR = ["KUPA", ...SISTEM_KUPALARI] as const;
export const Kupa = z.enum(KUPALAR);
export type Kupa = z.infer<typeof Kupa>;

/** Points of the system cups. */
export const KUPA_PUANI: Record<(typeof SISTEM_KUPALARI)[number], number> = {
  BILGELIK: 15,
  MERAK: 10,
  SINERJI: 10,
  ACIK_GOREV: 20,
};

const Kisi = z.object({
  employee_id: z.uuid(),
  ad_soyad: z.string().nullable(),
  sehir: z.string().nullable(),
});

export const Recognition = z.object({
  id: z.uuid(),
  kupa: Kupa,
  puan: z.number().int(),
  mesaj: z.string(),
  /** Sistem kupasında null. */
  veren: Kisi.nullable(),
  alan: Kisi,
  zaman: z.iso.datetime({ offset: true }),
  /** Gizlenen kupayı yalnızca İK, veren ve alan görür. */
  gizlendi: z
    .object({ zaman: z.iso.datetime({ offset: true }), gerekce: z.string() })
    .nullable(),
});
export type Recognition = z.infer<typeof Recognition>;

/** POST /recognitions */
export const RecognitionCreate = z
  .object({
    alan_id: z.uuid(),
    puan: z.literal([...KISI_KUPA_PUANLARI]).optional(),
    /** Older desktop apps only; see ESKI_KUPA_PUANI. */
    kupa: z.enum(["SORUN_COZME", "INOVASYON", "KRIZ"]).optional(),
    /** Neden: ne yaptı, neye yaradı. */
    mesaj: z.string().trim().min(10).max(500),
  })
  .refine((b) => b.puan !== undefined || b.kupa !== undefined, { path: ["puan"], message: "Kaç puan vereceğini seç" });

/** GET /recognitions — şirket içi akış, yeniden eskiye. */
export const RecognitionsQuery = z.object({
  /** Yalnızca bu kişinin aldığı ya da verdiği kupalar. */
  kisi: z.uuid().optional(),
  /** Bu kupadan öncekiler (sayfalama). */
  once: z.uuid().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(30),
});
export const RecognitionsResponse = z.object({
  kupalar: z.array(Recognition),
  /** Sonraki sayfa için `once`; yoksa null. */
  devam: z.uuid().nullable(),
});

const Toplam = z.object({ adet: z.number().int(), puan: z.number().int() });

/** GET /recognitions/me — haftalık jeton durumu ve izleyenin kupa toplamları. */
export const RecognitionsMeResponse = z.object({
  /** Bu haftanın pazartesisi (izleyenin saat dilimiyle). */
  hafta: z.iso.date(),
  haftalik_jeton: z.number().int(),
  kalan_jeton: z.number().int(),
  kisi_basi_haftalik: z.number().int(),
  /** Bu hafta kime kaç kupa verdi (kişi başı sınır için). */
  bu_hafta_verilen: z.array(z.object({ employee_id: z.uuid(), adet: z.number().int() })),
  aldiklarim: z.object({
    toplam: Toplam,
    bu_ay: Toplam,
    kupa_basina: z.record(Kupa, z.number().int()),
  }),
});

/** GET /recognitions/people — kupa verilebilecek kişiler (etkin çalışanlar, izleyen hariç). */
export const RecognitionPeopleResponse = z.object({
  kisiler: z.array(Kisi.extend({ birim: z.string().nullable() })),
});

/** POST /recognitions/:id/hide — İK. */
export const RecognitionParams = z.object({ id: z.uuid() });
export const RecognitionHide = z.object({ gerekce: z.string().trim().min(10).max(500) });
