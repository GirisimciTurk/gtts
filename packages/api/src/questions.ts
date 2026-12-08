import { z } from "zod";

/**
 * Soru Sor (SynergyHub). Herkes adıyla ya da anonim soru sorar; yanıtlar adıyladır. Soran en aydınlatıcı
 * yanıtı seçer, yanıtlayana Bilgelik Kupası gider. Anonim sorunun soranı hiçbir yerde tutulmaz: sorana bir
 * kez verilen anahtar soruyu sahiplenmenin tek yoludur. Haftanın Merak Sorusunu İK yayımlar; o hafta
 * yanıtlayan herkese Merak Puanı verilir.
 */
export const SoruTuru = z.enum(["SORU", "MERAK"]);

const Kisi = z.object({
  employee_id: z.uuid(),
  ad_soyad: z.string().nullable(),
  sehir: z.string().nullable(),
});

const Gizlendi = z.object({ zaman: z.iso.datetime({ offset: true }), gerekce: z.string() }).nullable();

export const Question = z.object({
  id: z.uuid(),
  tur: SoruTuru,
  baslik: z.string(),
  metin: z.string(),
  anonim: z.boolean(),
  /** Anonim soruda ve imha edilen kişinin sorusunda null. */
  soran: Kisi.nullable(),
  zaman: z.iso.datetime({ offset: true }),
  /** Merak sorusunun haftası (pazartesi); soruda null. */
  hafta: z.iso.date().nullable(),
  yanit_sayisi: z.number().int(),
  /** Soran en aydınlatıcı yanıtı seçti. */
  cozuldu: z.boolean(),
  /** İzleyen bu soruyu adıyla sordu. */
  benim: z.boolean(),
  /** Gizlenen soruyu yalnızca İK ve soran görür. */
  gizlendi: Gizlendi,
});
export type Question = z.infer<typeof Question>;

export const Answer = z.object({
  id: z.uuid(),
  yazan: Kisi,
  metin: z.string(),
  zaman: z.iso.datetime({ offset: true }),
  /** Soranın seçtiği yanıt (Bilgelik Kupası). */
  secildi: z.boolean(),
  benim: z.boolean(),
  gizlendi: Gizlendi,
});
export type Answer = z.infer<typeof Answer>;

/** GET /questions — yeniden eskiye. */
export const QuestionsQuery = z.object({
  tur: SoruTuru.default("SORU"),
  /** hepsi; yanitsiz: henüz yanıtı olmayanlar; benim: adımla sorduklarım. */
  durum: z.enum(["hepsi", "yanitsiz", "benim"]).default("hepsi"),
  once: z.uuid().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(30),
});
export const QuestionsResponse = z.object({
  sorular: z.array(Question),
  devam: z.uuid().nullable(),
});

export const QuestionParams = z.object({ id: z.uuid() });
export const QuestionDetail = z.object({ soru: Question, yanitlar: z.array(Answer) });

/** POST /questions */
export const QuestionCreate = z.object({
  baslik: z.string().trim().min(5).max(200),
  metin: z.string().trim().max(4000).default(""),
  /** Adım görünmesin: kimliğim, IP'im ve denetim kaydı tutulmaz; bana bir anahtar verilir. */
  anonim: z.boolean().default(false),
});
export const QuestionCreated = z.object({
  soru: Question,
  /** Yalnızca anonim soruda, bir kez: soruyu sahiplenmenin tek yolu (yanıtları görmek, yanıt seçmek). */
  anahtar: z.string().nullable(),
});

/** POST /questions/mine — anonim sorularım (anahtarlar URL'de görünmesin diye gövdede). */
export const QuestionsMine = z.object({ anahtarlar: z.array(z.string().min(20).max(100)).max(200) });
export const QuestionsMineResponse = z.object({
  sorular: z.array(Question.extend({ anahtar: z.string() })),
});

/** POST /questions/:id/answers */
export const AnswerCreate = z.object({ metin: z.string().trim().min(2).max(4000) });
export const AnswerCreated = Answer.extend({
  /** Merak sorusuna bu hafta ilk katılımda verilen puan; yoksa null. */
  merak_puani: z.number().int().nullable(),
});

/** POST /questions/:id/accept — en aydınlatıcı yanıtı seç (soran; anonim soruda anahtarla). */
export const AnswerAccept = z.object({
  yanit_id: z.uuid(),
  anahtar: z.string().min(20).max(100).optional(),
});

/** POST /questions/merak — Haftanın Merak Sorusu (İK). */
export const MerakCreate = z.object({
  baslik: z.string().trim().min(5).max(200),
  metin: z.string().trim().max(4000).default(""),
  /** Yayımlanacağı haftanın pazartesisi (İstanbul takvimi); bu hafta ya da sonrası. */
  hafta: z.iso.date(),
});

/** GET /questions/merak — bu haftanın Merak sorusu. */
export const MerakCurrent = z.object({
  hafta: z.iso.date(),
  soru: Question.nullable(),
  /** İzleyen bu hafta yanıtladı (puanını aldı). */
  katildin: z.boolean(),
  puan: z.number().int(),
});

/** POST /questions/:id/hide, POST /questions/answers/:id/hide — İK. */
export const QuestionHide = z.object({ gerekce: z.string().trim().min(10).max(500) });
