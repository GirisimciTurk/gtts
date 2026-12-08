/**
 * Tarayıcı eklentilerinin hataları hata kaydına gitmez (node --test).
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { eklentiHatasi } from "./hata.ts";

test("yığını yalnızca eklentide olan hata eklentinindir", () => {
  const yigin = "TypeError: Cannot read properties of undefined (reading 'M_ID')\n    at h (chrome-extension://abc/executors/200.js:1:761)\n    at C (chrome-extension://abc/executors/200.js:1:1442)";
  assert.equal(eklentiHatasi(undefined, yigin), true);
  assert.equal(eklentiHatasi(undefined, "h@moz-extension://abc/x.js:1:2\nC@moz-extension://abc/x.js:3:4"), true);
  assert.equal(eklentiHatasi("chrome-extension://abc/content.js", undefined), true);
});

test("panelin kendi hatası kaydedilir", () => {
  const yigin = "TypeError: x is undefined\n    at Kahve (https://ornek.test/panel/assets/index-1.js:1:2)\n    at h (chrome-extension://abc/x.js:1:1)";
  assert.equal(eklentiHatasi(undefined, yigin), false);
  assert.equal(eklentiHatasi("https://ornek.test/panel/assets/index-1.js", undefined), false);
  assert.equal(eklentiHatasi(undefined, undefined), false);
});
