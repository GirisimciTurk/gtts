/**
 * Özet e-postasının gerçek bir SMTP sunucusuna gönderimi (Mailpit). TEST_SMTP_HOST tanımlı değilse atlanır.
 *   docker run -d --rm -p 51025:1025 -p 58025:8025 axllent/mailpit:v1.29
 *   TEST_SMTP_HOST=127.0.0.1 TEST_SMTP_PORT=51025 TEST_SMTP_API=http://127.0.0.1:58025 pnpm vitest run test/smtp.int.test.ts
 */
import { describe, expect, it } from "vitest";
import { digestMessage, SmtpMailer } from "../src/jobs/email-digest.js";

const host = process.env.TEST_SMTP_HOST;

describe.skipIf(!host)("SMTP ile özet e-postası", () => {
  it("Mailpit'e Türkçe karakterlerle ulaşır", async () => {
    const mailer = await SmtpMailer.create({ host: host!, port: Number(process.env.TEST_SMTP_PORT ?? 1025), tls: "yok", from: "SyncHUB <gtts@sirket.test>" });
    const now = new Date("2026-12-02T17:30:00+03:00");
    const konu = `deneme-${Date.now()}`;
    const m = digestMessage("lider@sirket.test", "Şükrü Öztürk", [
      { id: "x", baslik: "Geç gelme: Ayşe Çelik", govde: "Beklenen 09:00, geliş 09:24", olusturma: new Date("2026-12-02T09:24:00+03:00") },
    ], now, "Europe/Istanbul");
    await mailer.send({ ...m, subject: `${m.subject} ${konu}` });

    const api = process.env.TEST_SMTP_API ?? "http://127.0.0.1:8025";
    const list = (await (await fetch(`${api}/api/v1/search?query=${encodeURIComponent(konu)}`)).json()) as {
      messages: { ID: string; Subject: string; To: { Address: string }[]; From: { Address: string } }[];
    };
    expect(list.messages).toHaveLength(1);
    const msg = list.messages[0]!;
    expect(msg.Subject).toBe(`SyncHUB: 1 okunmamış bildirim (2 Aralık 2026) ${konu}`);
    expect(msg.To[0]!.Address).toBe("lider@sirket.test");
    expect(msg.From.Address).toBe("gtts@sirket.test");
    const body = (await (await fetch(`${api}/api/v1/message/${msg.ID}`)).json()) as { Text: string; HTML: string };
    expect(body.Text).toContain("Merhaba Şükrü Öztürk,");
    expect(body.Text).toContain("09:24  Geç gelme: Ayşe Çelik — Beklenen 09:00, geliş 09:24");
    expect(body.HTML).toContain("<b>09:24</b> Geç gelme: Ayşe Çelik");
  });
});
