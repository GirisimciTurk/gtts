import assert from "node:assert/strict";
import type http from "node:http";
import { describe, it } from "node:test";
import { Backoff, beklemeMetni, istemciIp } from "./limits.js";

describe("hatalı giriş sınırı", () => {
  it("eşiğe kadar serbest, sonra bekleme her hatada ikiye katlanır (üst sınıra kadar)", () => {
    const b = new Backoff({ serbest: 3, ilkMs: 1000, enFazlaMs: 5000 });
    const t = 1_000_000;
    b.hata("ali", t);
    b.hata("ali", t);
    assert.equal(b.kalan("ali", t), 0);
    b.hata("ali", t);
    assert.equal(b.kalan("ali", t), 1000);
    b.hata("ali", t);
    assert.equal(b.kalan("ali", t), 2000);
    b.hata("ali", t);
    b.hata("ali", t);
    assert.equal(b.kalan("ali", t), 5000);
    assert.equal(b.kalan("ali", t + 5000), 0);
    assert.equal(b.kalan("ayse", t), 0);
  });

  it("başarı sayacı sıfırlar; bir saat hata olmazsa sayaç unutulur", () => {
    const b = new Backoff({ serbest: 2, ilkMs: 1000, enFazlaMs: 60_000 });
    const t = 5_000_000;
    b.hata("ali", t);
    b.basari("ali");
    b.hata("ali", t);
    assert.equal(b.kalan("ali", t), 0);
    b.hata("ali", t + 3_600_001);
    assert.equal(b.kalan("ali", t + 3_600_001), 0, "eski hata sayılmadı");
    b.hata("ali", t + 3_600_002);
    assert.ok(b.kalan("ali", t + 3_600_002) > 0);
    b.temizle(t + 3 * 3_600_000);
    assert.equal(b.boyut, 0);
  });

  it("bekleme metni saniye ya da dakika", () => {
    assert.equal(beklemeMetni(30), "Çok fazla hatalı deneme. 30 saniye sonra yeniden dene.");
    assert.equal(beklemeMetni(61), "Çok fazla hatalı deneme. 2 dakika sonra yeniden dene.");
  });

  it("istemci IP'si X-Forwarded-For'un son girdisi, yoksa bağlantı adresi", () => {
    const req = (xff: string | undefined, adres = "::ffff:10.0.0.5") =>
      ({ headers: xff === undefined ? {} : { "x-forwarded-for": xff }, socket: { remoteAddress: adres } }) as unknown as http.IncomingMessage;
    assert.equal(istemciIp(req("1.2.3.4, 5.6.7.8")), "5.6.7.8");
    assert.equal(istemciIp(req(undefined)), "10.0.0.5");
    assert.equal(istemciIp(req("")), "10.0.0.5");
  });
});
