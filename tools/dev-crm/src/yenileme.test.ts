import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Yenilemeler } from "./yenileme.js";

const sayac = () => {
  let i = 0;
  return () => `t${++i}`;
};

describe("döndürmeli yenileme token'ı", () => {
  it("her yenilemede eski token düşer, yenisi geçer", () => {
    const y = new Yenilemeler(sayac());
    const t1 = y.ver("P-1");
    const r = y.dondur(t1, 0);
    assert.deepEqual(r, { sub: "P-1", yeni: "t2" });
    assert.equal(y.etkin.has(t1), false);
    assert.equal(y.dondur("yok", 0), null);
  });

  it("yanıt ajana ulaşmadıysa eski token pay süresince bir kez daha geçer, kullanılmayan yenisi iptal edilir", () => {
    const y = new Yenilemeler(sayac(), 1000);
    const t1 = y.ver("P-1");
    const kayip = y.dondur(t1, 0)!.yeni; // yanıt kayboldu
    const r = y.dondur(t1, 500);
    assert.equal(r?.sub, "P-1");
    assert.equal(y.etkin.has(kayip), false);
    assert.equal(y.etkin.has(r!.yeni), true);
  });

  it("yenisi kullanıldıysa ya da pay süresi geçtiyse eski token geçmez", () => {
    const y = new Yenilemeler(sayac(), 1000);
    const t1 = y.ver("P-1");
    const t2 = y.dondur(t1, 0)!.yeni;
    y.dondur(t2, 100);
    assert.equal(y.dondur(t1, 200), null);

    const u1 = y.ver("P-2");
    y.dondur(u1, 0);
    assert.equal(y.dondur(u1, 1000), null);
  });
});
