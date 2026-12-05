import assert from "node:assert/strict";
import { mkdtempSync, statSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { Passwords, passwordProblem, randomPassword } from "./passwords.js";

const dosya = () => path.join(mkdtempSync(path.join(tmpdir(), "gtts-sifre-")), "sifreler.json");

describe("kişiye özel şifreler", () => {
  it("şifresi olmayan kişi için null (ortak şifreye düşülmez); şifreli kişi kendi şifresiyle girer", async () => {
    const p = new Passwords(dosya());
    await p.load();
    assert.equal(await p.check("P-1", "herhangi-bir-sifre"), null);
    await p.set("P-1", "Gizli-sifre-1", true);
    assert.equal(await p.check("P-1", "Gizli-sifre-1"), true);
    assert.equal(await p.check("P-1", "yanlis-sifre"), false);
    assert.equal(p.temporary("P-1"), true);
    assert.equal(p.has("P-2"), false);
  });

  it("dosya 0600 yazılır; başka süreç (kurtarma komutu) yazınca yeniden okunur ve dinleyiciye haber verilir", async () => {
    const yol = dosya();
    const calisan = new Passwords(yol);
    await calisan.load();
    await calisan.set("P-1", "Birinci-sifre", false);
    assert.equal(statSync(yol).mode & 0o777, 0o600);
    const degisen: string[] = [];
    calisan.watch((sub) => degisen.push(sub));

    const komut = new Passwords(yol);
    await komut.load();
    await komut.set("P-2", "Kurtarma-sifre", true);
    // Aynı milisaniyede yazılan dosya da değişmiş sayılsın diye zaman ileri alınır.
    const ileri = new Date(Date.now() + 5000);
    utimesSync(yol, ileri, ileri);

    assert.equal(await calisan.check("P-2", "Kurtarma-sifre"), true, "komutun verdiği şifre hemen geçer");
    assert.deepEqual(degisen, ["P-2"]);
    // Çalışan süreç yazarken komutun değişikliğini ezmez.
    await calisan.set("P-3", "Ucuncu-sifre", false);
    const yeniden = new Passwords(yol);
    await yeniden.load();
    assert.equal(await yeniden.check("P-2", "Kurtarma-sifre"), true);
    assert.equal(await yeniden.check("P-1", "Birinci-sifre"), true);
  });

  it("şifre kuralı ve üretilen şifre", () => {
    assert.equal(passwordProblem("kisa"), "Şifre en az 8 karakter olmalı");
    assert.equal(passwordProblem(" boslukla-baslar"), "Şifre boşlukla başlayıp bitemez");
    assert.equal(passwordProblem("Yeterince-uzun"), null);
    const s = randomPassword();
    assert.equal(s.length, 12);
    assert.match(s, /^[a-hjkmnp-zA-HJ-NP-Z2-9]+$/);
    assert.equal(passwordProblem(s), null);
  });
});
