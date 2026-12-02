/**
 * Zamanlanmış rapor gönderimi (günlük hesaplama işinin her turunda). Şartname v2 → API uç noktaları →
 * Dış sistemler: "belirli aralıklarla hedef sisteme gönderilebilir … gönderilen veriler HMAC ile imzalanır".
 *
 * - Dönem: günlük bir gün; haftalık Pazartesi–Pazar; aylık takvim ayı. Dönem, son gününün ertesi
 *   günü 12:00 UTC'den sonra gönderilir (o saatte bütün ofislerin günü kapanmış olur).
 * - Gövde JSON (`ReportDeliveryPayload`) ya da CSV. İmza: `X-GTTS-Signature: sha256=<hex>`,
 *   HMAC-SHA256(imza anahtarı, `<X-GTTS-Timestamp>.<gövde>`); alıcı zaman damgasını da denetler.
 *   `X-GTTS-Delivery` her denemenin kimliğidir; aynı dönem yeniden denenebileceği için alıcı
 *   `X-GTTS-Subscription` + dönem ile tekilleştirir.
 * - 2xx başarıdır; yönlendirme izlenmez. Başarısızlıkta 15 dk, 1 sa, 4 sa, 16 sa sonra yeniden
 *   denenir; beşinci başarısızlıktan sonra o dönemden vazgeçilir. Her deneme `report_deliveries`'e yazılır.
 * - Hedef, varsayılan olarak yalnızca https ve genel internet adresi olabilir: ad çözümlemesi bağlantı
 *   anında denetlenir, özel ağ ve loopback adresleri reddedilir (REPORT_DELIVERY_ALLOW_PRIVATE).
 */
import { createHmac, randomUUID } from "node:crypto";
import { lookup as dnsLookup, type LookupAddress, type LookupAllOptions } from "node:dns";
import { request as httpsRequest } from "node:https";
import { request as httpRequest } from "node:http";
import { BlockList, isIP } from "node:net";
import { sql } from "drizzle-orm";
import type { ExtReportType } from "@gtts/api";
import { queryRows, type Db } from "../db/client.js";
import { addDays } from "../compute/tz.js";
import { extReport, extSheet } from "../reports/ext.js";
import { csv } from "../reports/csv.js";
import type { TIME_BY_DIMENSIONS } from "@gtts/api";

export type Frequency = "GUNLUK" | "HAFTALIK" | "AYLIK";
export const MAX_ATTEMPTS = 5;
const RETRY_MIN = [15, 60, 240, 960];
const BATCH = 50;
const TIMEOUT_MS = 30_000;

export interface SendResult {
  status: number;
}
export type Sender = (url: string, body: Buffer, headers: Record<string, string>) => Promise<SendResult>;

// ───────────── Dönemler ─────────────

const lastDayOfMonth = (d: string) => addDays(addDays(`${d.slice(0, 8)}28`, 4).slice(0, 8) + "01", -1);
const weekday = (d: string) => new Date(`${d}T00:00:00Z`).getUTCDay(); // 0 = Pazar

/** `bugun` tarihini içeren dönemin son günü. */
export function periodEnd(siklik: Frequency, bugun: string): string {
  if (siklik === "GUNLUK") return bugun;
  if (siklik === "HAFTALIK") return addDays(bugun, (7 - weekday(bugun)) % 7);
  return lastDayOfMonth(bugun);
}

/** Son günü `bitis` olan dönemin ilk günü. */
export function periodStart(siklik: Frequency, bitis: string): string {
  if (siklik === "GUNLUK") return bitis;
  if (siklik === "HAFTALIK") return addDays(bitis, -6);
  return `${bitis.slice(0, 8)}01`;
}

/** Sıradaki dönemin son günü. */
export function nextPeriodEnd(siklik: Frequency, bitis: string): string {
  if (siklik === "GUNLUK") return addDays(bitis, 1);
  if (siklik === "HAFTALIK") return addDays(bitis, 7);
  return lastDayOfMonth(addDays(bitis, 1));
}

/** Dönemin gönderilebileceği an: son gününün ertesi günü 12:00 UTC. */
export const dueAt = (bitis: string) => new Date(`${addDays(bitis, 1)}T12:00:00Z`);

// ───────────── İmza ─────────────

export function sign(imzaAnahtari: string, zaman: string, govde: Buffer): string {
  return "sha256=" + createHmac("sha256", imzaAnahtari).update(`${zaman}.`).update(govde).digest("hex");
}

// ───────────── Gönderici ─────────────

const OZEL = new BlockList();
for (const [a, p] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) OZEL.addSubnet(a, p, "ipv4");
for (const [a, p] of [["::", 128], ["::1", 128], ["fc00::", 7], ["fe80::", 10], ["ff00::", 8]] as const) OZEL.addSubnet(a, p, "ipv6");

/** Özel ağ, loopback, link-local ya da çok noktaya yayın adresi mi (IPv4'e eşlenmiş IPv6 dahil). */
export function isPrivateAddress(adres: string): boolean {
  const eslenmis = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(adres);
  if (eslenmis) return OZEL.check(eslenmis[1]!, "ipv4");
  const tur = isIP(adres);
  if (tur === 4) return OZEL.check(adres, "ipv4");
  if (tur === 6) return OZEL.check(adres, "ipv6");
  return true;
}

/** Hedef adres kuralı (abonelik tanımında ve gönderimde). Uygunsa null, değilse neden. */
export function targetProblem(url: string, allowPrivate: boolean): string | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return "Hedef adres geçerli bir URL değil";
  }
  if (u.username || u.password) return "Hedef adres kullanıcı adı ya da parola içeremez";
  if (u.protocol !== "https:" && !(allowPrivate && u.protocol === "http:")) return "Hedef adres https olmalı";
  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (!allowPrivate && (host === "localhost" || (isIP(host) && isPrivateAddress(host)))) return "Hedef adres özel ağda olamaz";
  return null;
}

/** Ad çözücü (bütün adresler); varsayılan işletim sisteminin çözücüsü. */
export type Resolver = (host: string, o: LookupAllOptions, cb: (err: NodeJS.ErrnoException | null, adresler: LookupAddress[]) => void) => void;
const sistemCozucusu: Resolver = (host, o, cb) => dnsLookup(host, o, cb);

/** https (ya da izinliyse http) POST; ad çözümlemesi bağlantı anında özel adreslere karşı denetlenir. */
export function httpSender(opts: { allowPrivate: boolean; timeoutMs?: number; resolve?: Resolver }): Sender {
  const cozucu = opts.resolve ?? sistemCozucusu;
  return (url, body, headers) =>
    new Promise((resolve, reject) => {
      const sorun = targetProblem(url, opts.allowPrivate);
      if (sorun) return reject(new Error(sorun));
      const u = new URL(url);
      const istek = (u.protocol === "https:" ? httpsRequest : httpRequest)(
        u,
        {
          method: "POST",
          headers: { ...headers, "content-length": String(body.length), "user-agent": "GTTS-Zaman-Servisi" },
          timeout: opts.timeoutMs ?? TIMEOUT_MS,
          lookup: (host, o, cb) =>
            cozucu(host, { ...o, all: true }, (err, adresler) => {
              if (err) return cb(err, "", 0);
              const yasak = !opts.allowPrivate && adresler.some((a) => isPrivateAddress(a.address));
              if (yasak) return cb(new Error("Hedef adres özel ağa çözümleniyor"), "", 0);
              if (o.all) return (cb as unknown as (e: null, a: LookupAddress[]) => void)(null, adresler);
              cb(null, adresler[0]!.address, adresler[0]!.family);
            }),
        },
        (yanit) => {
          yanit.resume(); // gövde okunmaz
          yanit.on("end", () => resolve({ status: yanit.statusCode ?? 0 }));
          yanit.on("error", reject);
        },
      );
      istek.on("timeout", () => istek.destroy(new Error("Zaman aşımı")));
      istek.on("error", reject);
      istek.end(body);
    });
}

// ───────────── İş ─────────────

type Due = {
  id: string; api_client_id: string; rapor_turu: ExtReportType; siklik: Frequency; hedef_url: string; format: "json" | "csv";
  birim: string | null; boyut: (typeof TIME_BY_DIMENSIONS)[number] | null; dil: "tr" | "en"; sonraki_bitis: string; deneme: number;
  birimler: string[]; kisi_bazinda: boolean; imza_anahtari: string;
};

export interface DeliveryResult {
  basarili: number;
  hatali: number;
}

/** Zamanı gelen her abonelik için bir dönem gönderir (geride kalanlar sonraki turlarda). */
export async function deliverReports(
  db: Db, now: Date, sender: Sender, onError?: (err: unknown, subscriptionId: string) => void,
): Promise<DeliveryResult> {
  const n = now.toISOString();
  const due = await queryRows<Due>(
    db,
    sql`SELECT s.id, s.api_client_id, s.rapor_turu, s.siklik, s.hedef_url, s.format, s.birim::text AS birim, s.boyut, s.dil,
               to_char(s.sonraki_bitis, 'YYYY-MM-DD') AS sonraki_bitis, s.deneme,
               c.birimler::text[] AS birimler, c.kisi_bazinda, c.imza_anahtari
        FROM report_subscriptions s JOIN api_clients c ON c.id = s.api_client_id
        WHERE s.aktif AND c.aktif
          AND ${n}::timestamptz >= ((s.sonraki_bitis + 1) + time '12:00') AT TIME ZONE 'UTC'
          AND (s.sonraki_deneme IS NULL OR s.sonraki_deneme <= ${n}::timestamptz)
        ORDER BY s.sonraki_bitis, s.id
        LIMIT ${BATCH}`,
  );
  const sonuc: DeliveryResult = { basarili: 0, hatali: 0 };
  for (const s of due) {
    const from = periodStart(s.siklik, s.sonraki_bitis);
    const to = s.sonraki_bitis;
    const gonderimId = randomUUID();
    const deneme = s.deneme + 1;
    const basla = Date.now();
    let http: number | null = null;
    let hata: string | null = null;
    let bayt = 0;
    try {
      const rapor = await extReport(db, { birimler: s.birimler, kisiBazinda: s.kisi_bazinda }, s.rapor_turu, {
        from, to, birim: s.birim ?? undefined, boyut: s.boyut ?? "musteri",
      });
      const govde = Buffer.from(
        s.format === "json"
          ? JSON.stringify({ abonelik_id: s.id, gonderim_id: gonderimId, donem: { from, to }, rapor })
          : csv(extSheet(rapor, s.dil), s.dil === "en" ? "en-US" : "tr-TR"),
        "utf8",
      );
      bayt = govde.length;
      const zaman = String(Math.floor(now.getTime() / 1000));
      const r = await sender(s.hedef_url, govde, {
        "content-type": s.format === "json" ? "application/json" : "text/csv; charset=utf-8",
        "x-gtts-timestamp": zaman,
        "x-gtts-signature": sign(s.imza_anahtari, zaman, govde),
        "x-gtts-delivery": gonderimId,
        "x-gtts-subscription": s.id,
        "x-gtts-period": `${from}/${to}`,
      });
      http = r.status;
      if (r.status < 200 || r.status >= 300) hata = `Hedef ${r.status} döndü`;
    } catch (err) {
      hata = (err instanceof Error ? err.message : String(err)).slice(0, 500);
      onError?.(err, s.id);
    }
    const basarili = hata === null;
    const son = basarili || deneme >= MAX_ATTEMPTS;
    await db.transaction(async (tx) => {
      await tx.execute(sql`
        INSERT INTO report_deliveries (id, subscription_id, donem_baslangic, donem_bitis, deneme, durum, http_kodu, hata, son_deneme, sure_ms, bayt)
        VALUES (${gonderimId}, ${s.id}, ${from}::date, ${to}::date, ${deneme}, ${basarili ? "BASARILI" : "HATA"}, ${http}, ${hata},
                ${son}, ${Date.now() - basla}, ${bayt})`);
      if (son) {
        await tx.execute(sql`
          UPDATE report_subscriptions SET sonraki_bitis = ${nextPeriodEnd(s.siklik, to)}::date, deneme = 0, sonraki_deneme = NULL
          WHERE id = ${s.id}`);
      } else {
        const sonraki = new Date(now.getTime() + RETRY_MIN[deneme - 1]! * 60_000).toISOString();
        await tx.execute(sql`UPDATE report_subscriptions SET deneme = ${deneme}, sonraki_deneme = ${sonraki}::timestamptz WHERE id = ${s.id}`);
      }
    });
    if (basarili) sonuc.basarili++;
    else sonuc.hatali++;
  }
  return sonuc;
}
