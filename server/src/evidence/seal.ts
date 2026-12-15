/**
 * Günlük mühür: kayıtların sonradan değiştirilmediğinin kanıtı (0045_muhurler.sql).
 *
 * Her UTC günü kapandıktan sonra (10 dk pay) o gün veritabanına yazılan
 * - ajan olayları (çalışan başına: sayı ve satırların SHA-256 özeti),
 * - denetim kaydı satırları (her biri),
 * - ekler (her biri; dosyanın kendi SHA-256'sı satıra dahil)
 * kanonik satırlara çevrilir, sıralanır (`icerik`) ve önceki günün köküne zincirlenir:
 * `kok = sha256(onceki_kok + "\n" + icerik)`. TSA tanımlıysa kök RFC 3161 ile damgalanır.
 *
 * Doğrulama (`verifySeals`) bugünkü veriden aynı satırları yeniden üretir ve mühürle karşılaştırır: değişen,
 * eksik ve sonradan eklenen satırlar ayrı ayrı bildirilir; kişi bazında imha edilen çalışanın eksik satırları
 * "imha" sayılır. Zincir (her mühürün `onceki_kok`u bir öncekinin kökü) ve zaman damgası da doğrulanır.
 */
import { sql } from "drizzle-orm";
import type { FastifyBaseLogger } from "fastify";
import type * as pkijs from "pkijs";
import { queryRows, type Db } from "../db/client.js";
import { requestTimestamp, sha256Hex, verifyTimestampToken } from "./tsa.js";

/** İlk mühürün önceki kökü. */
export const GENESIS = "0".repeat(64);
/** Gün bittikten sonra bu kadar beklenir (geç kapanan işlemler o güne yazılmış olsun). */
export const SEAL_GRACE_MS = 10 * 60 * 1000;
/** Bir çalıştırmada en fazla bu kadar gün mühürlenir (ilk kurulumda geçmiş günler parça parça). */
const MAX_DAYS_PER_RUN = 60;

export interface TsaOptions {
  url: string;
  fetch?: typeof fetch;
}

/** Zaman damgası satırının kanonik biçimi: UTC, mikrosaniye. NULL boş metin. */
const ts = (col: ReturnType<typeof sql>) => sql`coalesce(to_char(${col} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'), '')`;
const txt = (col: ReturnType<typeof sql>) => sql`coalesce((${col})::text, '')`;

/**
 * Bir günün mühür satırları, sıralı. Each company has its own chain of seals; the company is named in the queries
 * because the verification tool may run as the owner, past row security. Alanlar `|` ile ayrılır; satır biçimi değişirse eski mühürler
 * doğrulanamaz: yalnızca yeni alan eklemek için yeni bir satır türü açılmalıdır.
 */
export async function sealLines(db: Db, gun: string): Promise<string[]> {
  const bas = sql`${gun}::date::timestamp AT TIME ZONE 'UTC'`;
  const son = sql`(${gun}::date + 1)::timestamp AT TIME ZONE 'UTC'`;
  const rows = await queryRows<{ satir: string }>(db, sql`
    SELECT 'olay ' || employee_id || ' ' || count(*) || ' ' ||
           encode(sha256(convert_to(string_agg(concat_ws('|',
             id, event_uuid, device_id, tip, ${ts(sql`cihaz_zamani`)}, ${ts(sql`sunucu_zamani`)}, ${txt(sql`office_id`)},
             ${txt(sql`ag_eslesti`)}, saat_sapmasi, gecikmeli, zaman_dogrulandi, ${ts(sql`bildirilen_zaman`)}
           ), E'\\n' ORDER BY id), 'UTF8')), 'hex') AS satir
    FROM agent_events WHERE sirket_id = gtts_varsayilan_sirket() AND sunucu_zamani >= ${bas} AND sunucu_zamani < ${son}
    GROUP BY employee_id
    UNION ALL
    SELECT 'denetim ' || id || ' ' || coalesce(nullif(replace(hedef, ' ', '_'), ''), '-') || ' ' ||
           encode(sha256(convert_to(concat_ws('|', id, yapan, islem, hedef, ${txt(sql`ayrinti`)}, ${ts(sql`zaman`)}), 'UTF8')), 'hex')
    FROM audit_log WHERE sirket_id = gtts_varsayilan_sirket() AND zaman >= ${bas} AND zaman < ${son}
    UNION ALL
    SELECT 'ek ' || id || ' ' || employee_id || ' ' ||
           encode(sha256(convert_to(concat_ws('|', id, kayit_turu, kayit_id, employee_id, yukleyen, ${txt(sql`device_id`)},
             ${txt(sql`kaynak`)}, dosya_adi, mime, boyut_bayt, sha256, ${ts(sql`yukleme_zamani`)}, ${ts(sql`cekim_zamani`)},
             ozel_nitelikli), 'UTF8')), 'hex')
    FROM attachments WHERE sirket_id = gtts_varsayilan_sirket() AND yukleme_zamani >= ${bas} AND yukleme_zamani < ${son}`);
  return rows.map((r) => r.satir).sort();
}

/** Kökün ön görüntüsü: zaman damgası bunun SHA-256'sını (yani kökü) imzalar. */
export const sealPreimage = (oncekiKok: string, icerik: string): Buffer => Buffer.from(`${oncekiKok}\n${icerik}`, "utf8");
export const sealRoot = (oncekiKok: string, icerik: string): string => sha256Hex(`${oncekiKok}\n${icerik}`);

const lineKey = (satir: string): string => satir.split(" ").slice(0, 2).join(" ");

export interface SealRunResult {
  muhurlenen: number;
  damgalanan: number;
  damga_hatasi: number;
}

/** Mühürlenmemiş kapanmış günleri sırayla mühürler; TSA varsa damgası olmayanları damgalar. */
export async function sealDays(db: Db, now: Date, tsa: TsaOptions | null, log?: FastifyBaseLogger): Promise<SealRunResult> {
  const sonGun = new Date(now.getTime() - SEAL_GRACE_MS - 24 * 3600 * 1000).toISOString().slice(0, 10);
  const [son] = await queryRows<{ gun: string; kok: string }>(db, sql`SELECT gun::text AS gun, kok FROM evidence_seals WHERE sirket_id = gtts_varsayilan_sirket() ORDER BY gun DESC LIMIT 1`);
  let baslangic: string | null;
  if (son) {
    baslangic = nextDay(son.gun);
  } else {
    // İlk mühür: verinin olduğu ilk günden.
    const [ilk] = await queryRows<{ gun: string | null }>(db, sql`
      SELECT (least(
        (SELECT min(sunucu_zamani) FROM agent_events WHERE sirket_id = gtts_varsayilan_sirket()),
        (SELECT min(zaman) FROM audit_log WHERE sirket_id = gtts_varsayilan_sirket()),
        (SELECT min(yukleme_zamani) FROM attachments WHERE sirket_id = gtts_varsayilan_sirket())
      ) AT TIME ZONE 'UTC')::date::text AS gun`);
    baslangic = ilk?.gun ?? null;
  }
  let onceki = son?.kok ?? GENESIS;
  let muhurlenen = 0;
  for (let gun = baslangic; gun && gun <= sonGun && muhurlenen < MAX_DAYS_PER_RUN; gun = nextDay(gun)) {
    const satirlar = await sealLines(db, gun);
    const icerik = satirlar.join("\n");
    const kok = sealRoot(onceki, icerik);
    const say = (tur: string) => satirlar.filter((s) => s.startsWith(`${tur} `)).length;
    const olay = satirlar.filter((s) => s.startsWith("olay ")).reduce((t, s) => t + Number(s.split(" ")[2]), 0);
    await db.execute(sql`
      INSERT INTO evidence_seals (gun, onceki_kok, icerik, kok, olay_sayisi, denetim_sayisi, ek_sayisi)
      VALUES (${gun}, ${onceki}, ${icerik}, ${kok}, ${olay}, ${say("denetim")}, ${say("ek")})`);
    onceki = kok;
    muhurlenen++;
  }

  let damgalanan = 0;
  let damga_hatasi = 0;
  if (tsa) {
    const bekleyen = await queryRows<{ gun: string; onceki_kok: string; icerik: string }>(db, sql`
      SELECT gun::text AS gun, onceki_kok, icerik FROM evidence_seals WHERE sirket_id = gtts_varsayilan_sirket() AND zaman_damgasi IS NULL ORDER BY gun LIMIT ${MAX_DAYS_PER_RUN}`);
    for (const m of bekleyen) {
      try {
        const { token, zaman } = await requestTimestamp(tsa.url, sealPreimage(m.onceki_kok, m.icerik), tsa.fetch);
        await db.execute(sql`
          UPDATE evidence_seals SET zaman_damgasi = ${token}, damga_zamani = ${zaman.toISOString()}, damga_kaynagi = ${tsa.url}
          WHERE sirket_id = gtts_varsayilan_sirket() AND gun = ${m.gun} AND zaman_damgasi IS NULL`);
        damgalanan++;
      } catch (err) {
        damga_hatasi++;
        log?.error({ err, gun: m.gun }, "mühür zaman damgası alınamadı; sonraki turda yeniden denenecek");
        break; // TSA ulaşılamıyorsa öbür günleri de denemeye gerek yok.
      }
    }
  }
  return { muhurlenen, damgalanan, damga_hatasi };
}

export type LineStatus = "DEGISMIS" | "EKSIK" | "IMHA" | "FAZLA";

export interface SealCheck {
  gun: string;
  kok: string;
  /** Mühürün `onceki_kok`u bir önceki mühürün kökü mü (ilk mühürde başlangıç kökü). */
  zincir: boolean;
  /** Mühürün kökü kendi içeriğinden yeniden hesaplanınca tutuyor mu. */
  kok_tutarli: boolean;
  damga: { durum: "YOK" | "GECERLI" | "GECERSIZ"; zaman: string | null; tsa: string | null; zincir: boolean; hata?: string };
  /** Bugünkü veriyle mühür arasındaki farklar (boşsa veri mühürlendiği gibi). */
  farklar: { satir: string; durum: LineStatus }[];
}

export interface VerifyOptions {
  from?: string;
  to?: string;
  /** TSA kök sertifikaları; verilirse damganın zinciri de denetlenir. */
  trusted?: readonly pkijs.Certificate[];
}

/** Mühürleri doğrular (tarih sırasıyla). Kurcalanma yoksa her günde zincir, kök ve damga tamam, fark yok
 *  (imha edilen kişilerin satırları dışında). */
export async function verifySeals(db: Db, opts: VerifyOptions = {}): Promise<SealCheck[]> {
  const muhurler = await queryRows<{ gun: string; onceki_kok: string; icerik: string; kok: string; zaman_damgasi: Buffer | null }>(db, sql`
    SELECT gun::text AS gun, onceki_kok, icerik, kok, zaman_damgasi FROM evidence_seals
    WHERE sirket_id = gtts_varsayilan_sirket() AND (${opts.from ?? null}::date IS NULL OR gun >= ${opts.from ?? null}::date)
      AND (${opts.to ?? null}::date IS NULL OR gun <= ${opts.to ?? null}::date)
    ORDER BY gun`);
  if (muhurler.length === 0) return [];
  // Zincir için aralıktan önceki mühür.
  const [once] = await queryRows<{ kok: string }>(db, sql`SELECT kok FROM evidence_seals WHERE sirket_id = gtts_varsayilan_sirket() AND gun < ${muhurler[0]!.gun}::date ORDER BY gun DESC LIMIT 1`);
  const imha = new Set(
    (await queryRows<{ id: string }>(db, sql`SELECT id::text AS id FROM employees WHERE imha_zamani IS NOT NULL`)).map((r) => r.id),
  );
  let beklenen = once?.kok ?? GENESIS;
  const out: SealCheck[] = [];
  for (const m of muhurler) {
    const zincir = m.onceki_kok === beklenen;
    const kok_tutarli = sealRoot(m.onceki_kok, m.icerik) === m.kok;
    beklenen = m.kok;

    let damga: SealCheck["damga"] = { durum: "YOK", zaman: null, tsa: null, zincir: false };
    if (m.zaman_damgasi) {
      try {
        const d = await verifyTimestampToken(m.zaman_damgasi, sealPreimage(m.onceki_kok, m.icerik), opts.trusted);
        damga = { durum: "GECERLI", zaman: d.zaman.toISOString(), tsa: d.tsa, zincir: d.zincir };
      } catch (err) {
        damga = { durum: "GECERSIZ", zaman: null, tsa: null, zincir: false, hata: err instanceof Error ? err.message : String(err) };
      }
    }

    const muhurlu = m.icerik === "" ? [] : m.icerik.split("\n");
    const simdi = await sealLines(db, m.gun);
    const simdiSet = new Set(simdi);
    const simdiAnahtar = new Map(simdi.map((s) => [lineKey(s), s]));
    const muhurAnahtar = new Set(muhurlu.map(lineKey));
    const farklar: SealCheck["farklar"] = [];
    for (const s of muhurlu) {
      if (simdiSet.has(s)) continue;
      if (simdiAnahtar.has(lineKey(s))) farklar.push({ satir: s, durum: "DEGISMIS" });
      else farklar.push({ satir: s, durum: imhaEdilen(s, imha) ? "IMHA" : "EKSIK" });
    }
    for (const s of simdi) if (!muhurAnahtar.has(lineKey(s))) farklar.push({ satir: s, durum: "FAZLA" });
    out.push({ gun: m.gun, kok: m.kok, zincir, kok_tutarli, damga, farklar });
  }
  return out;
}

/** Satır imha edilen bir çalışana mı ait (olay ve ek satırında çalışan, denetimde hedef). */
function imhaEdilen(satir: string, imha: ReadonlySet<string>): boolean {
  const p = satir.split(" ");
  if (p[0] === "olay") return imha.has(p[1]!);
  if (p[0] === "ek") return imha.has(p[2]!);
  if (p[0] === "denetim") return p[2]!.startsWith("employee:") && imha.has(p[2]!.slice("employee:".length));
  return false;
}

/** Doğrulama sonucunda kurcalanma belirtisi var mı (imha dışında). */
export function hasProblems(c: SealCheck): boolean {
  return !c.zincir || !c.kok_tutarli || c.damga.durum === "GECERSIZ" || c.farklar.some((f) => f.durum !== "IMHA");
}

function nextDay(gun: string): string {
  const d = new Date(`${gun}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}
