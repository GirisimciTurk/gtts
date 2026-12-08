/**
 * Altın Çakışma Penceresinin şehirlerdeki karşılığı yaz saatini izler (node --test).
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { CAKISMA, saatDilimde, sehirBul, yerelAn } from "./sehirler.ts";

const pencere = (tarih: string, tz: string) =>
  `${saatDilimde(yerelAn(tarih, CAKISMA.baslangic, CAKISMA.saat_dilimi), tz)}–${saatDilimde(yerelAn(tarih, CAKISMA.bitis, CAKISMA.saat_dilimi), tz)}`;

test("kışın 16:30–19:30 İstanbul: Berlin 14:30, Boston 08:30", () => {
  assert.equal(pencere("2026-01-15", "Europe/Istanbul"), "16:30–19:30");
  assert.equal(pencere("2026-01-15", "Europe/Berlin"), "14:30–17:30");
  assert.equal(pencere("2026-01-15", "America/New_York"), "08:30–11:30");
});

test("yazın Berlin ve Boston bir saat ileri", () => {
  assert.equal(pencere("2026-07-15", "Europe/Berlin"), "15:30–18:30");
  assert.equal(pencere("2026-07-15", "America/New_York"), "09:30–12:30");
});

test("ABD yaz saatine Avrupa'dan önce geçer (Mart arası)", () => {
  assert.equal(pencere("2026-03-16", "America/New_York"), "09:30–12:30");
  assert.equal(pencere("2026-03-16", "Europe/Berlin"), "14:30–17:30");
});

test("yerelAn: yaz saatine geçiş gününde de doğru an", () => {
  assert.equal(yerelAn("2026-03-29", "12:00", "Europe/Berlin").toISOString(), "2026-03-29T10:00:00.000Z");
  assert.equal(yerelAn("2026-03-28", "12:00", "Europe/Berlin").toISOString(), "2026-03-28T11:00:00.000Z");
});

test("şehir adı büyük/küçük harf ve Türkçe karakterden bağımsız", () => {
  assert.equal(sehirBul("istanbul")?.ad, "İstanbul");
  assert.equal(sehirBul("BOSTON")?.saat_dilimi, "America/New_York");
  assert.equal(sehirBul(" ankara ")?.ulke, "TR");
  assert.equal(sehirBul("Münih"), undefined);
});
