/**
 * Bildirimlerin günlük özet e-postası (günlük hesaplama işinin her turunda denenir). Kişi başına günde
 * bir e-posta, alıcının yerel saatiyle 17:30'dan sonraki ilk turda: e-postayla gitmemiş, okunmamış
 * ve son 24 saatte oluşmuş bildirimler. Okunmamış bildirim yoksa e-posta gitmez. Gönderim
 * başarısız olursa o gün sonraki turlarda yeniden denenir.
 */
import { createTransport, type Transporter } from "nodemailer";
import { readFile } from "node:fs/promises";
import { sql } from "drizzle-orm";
import { queryRows, type Db } from "../db/client.js";
import { zonedToUtc } from "../compute/tz.js";

export const DIGEST_LOCAL_TIME = "17:30";
const WINDOW_HOURS = 24;

export interface MailMessage {
  to: string;
  subject: string;
  text: string;
  html: string;
}

export interface Mailer {
  send(m: MailMessage): Promise<void>;
}

export interface SmtpOptions {
  host: string;
  port: number;
  /** starttls (587), tls (465) ya da yok (yalnızca geliştirme). */
  tls: "starttls" | "tls" | "yok";
  user?: string;
  passwordFile?: string;
  from: string;
}

export class SmtpMailer implements Mailer {
  private constructor(
    private readonly transport: Transporter,
    private readonly from: string,
  ) {}

  static async create(o: SmtpOptions): Promise<SmtpMailer> {
    const pass = o.passwordFile ? (await readFile(o.passwordFile, "utf8")).trim() : undefined;
    const transport = createTransport({
      host: o.host,
      port: o.port,
      secure: o.tls === "tls",
      requireTLS: o.tls === "starttls",
      ignoreTLS: o.tls === "yok",
      auth: o.user ? { user: o.user, pass } : undefined,
    });
    return new SmtpMailer(transport, o.from);
  }

  async send(m: MailMessage): Promise<void> {
    await this.transport.sendMail({ from: this.from, to: m.to, subject: m.subject, text: m.text, html: m.html });
  }
}

const localDate = (now: Date, tz: string) => new Intl.DateTimeFormat("en-CA", { timeZone: tz }).format(now);
const longDate = (now: Date, tz: string) =>
  new Intl.DateTimeFormat("tr-TR", { timeZone: tz, day: "numeric", month: "long", year: "numeric" }).format(now);
const hhmm = (d: Date, tz: string) =>
  new Intl.DateTimeFormat("tr-TR", { timeZone: tz, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(d);
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

interface Item {
  id: string;
  baslik: string;
  govde: string;
  olusturma: Date;
}

export function digestMessage(to: string, ad: string, items: Item[], now: Date, tz: string): MailMessage {
  const gun = longDate(now, tz);
  const subject = `SyncHUB: ${items.length} okunmamış bildirim (${gun})`;
  const lines = items.map((i) => `${hhmm(i.olusturma, tz)}  ${i.baslik}${i.govde ? ` — ${i.govde}` : ""}`);
  const text = [
    `Merhaba ${ad},`,
    "",
    `SyncHUB'da ${items.length} okunmamış bildiriminiz var:`,
    "",
    ...lines,
    "",
    "Bildirimlerin tamamı ve ayrıntıları CRM'deki bildirim listesindedir. Bu e-posta günde bir kez gönderilir.",
  ].join("\n");
  const html =
    `<p>Merhaba ${esc(ad)},</p><p>SyncHUB'da ${items.length} okunmamış bildiriminiz var:</p><ul>` +
    items
      .map((i) => `<li><b>${esc(hhmm(i.olusturma, tz))}</b> ${esc(i.baslik)}${i.govde ? ` — ${esc(i.govde)}` : ""}</li>`)
      .join("") +
    `</ul><p style="color:#666">Bildirimlerin tamamı ve ayrıntıları CRM'deki bildirim listesindedir. Bu e-posta günde bir kez gönderilir.</p>`;
  return { to, subject, text, html };
}

export interface DigestResult {
  gonderilen: number;
  hatali: number;
}

export async function sendDigests(db: Db, now: Date, mailer: Mailer, onError?: (err: unknown, employeeId: string) => void): Promise<DigestResult> {
  const people = await queryRows<{ id: string; eposta: string; ad: string; saat_dilimi: string; son_ozet_tarihi: string | null }>(
    db,
    sql`SELECT id, eposta, coalesce(ad_soyad, crm_personel_id) AS ad, saat_dilimi, son_ozet_tarihi::text
        FROM employees WHERE aktif AND eposta IS NOT NULL`,
  );
  let gonderilen = 0;
  let hatali = 0;
  for (const p of people) {
    const tarih = localDate(now, p.saat_dilimi);
    if (p.son_ozet_tarihi === tarih || now < zonedToUtc(tarih, DIGEST_LOCAL_TIME, p.saat_dilimi)) continue;
    try {
      const items = await queryRows<Item>(
        db,
        sql`SELECT id, baslik, govde, olusturma FROM notifications
            WHERE alici_id = ${p.id} AND okundu IS NULL AND eposta_zamani IS NULL
              AND olusturma > ${now.toISOString()}::timestamptz - make_interval(hours => ${WINDOW_HOURS})
            ORDER BY sira`,
      );
      if (items.length > 0) {
        await mailer.send(digestMessage(p.eposta, p.ad, items, now, p.saat_dilimi));
        await db.execute(sql`
          UPDATE notifications SET eposta_zamani = ${now.toISOString()}::timestamptz
          WHERE id = ANY(${sql.param(items.map((i) => i.id))}::uuid[])`);
        gonderilen++;
      }
      await db.execute(sql`UPDATE employees SET son_ozet_tarihi = ${tarih}::date WHERE id = ${p.id}`);
    } catch (err) {
      hatali++;
      onError?.(err, p.id);
    }
  }
  return { gonderilen, hatali };
}
