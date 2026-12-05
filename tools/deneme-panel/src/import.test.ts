/**
 * Toplu aktarımın ayrıştırıcıları (node --test; tür denetiminden hariç, Node türleri kaldırarak çalıştırır).
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ManagedOffice, ManagedUnit } from "@gtts/api";
import { parseGunler, parseTable, toRows } from "./import.ts";

test("çalışma günleri: tam adlar kısaltmalardan önce (Pazartesi Pazar, Cumartesi Cuma değil)", () => {
  assert.deepEqual(parseGunler("Pazartesi-Cuma"), [1, 2, 3, 4, 5]);
  assert.deepEqual(parseGunler("Pazartesi – Cumartesi"), [1, 2, 3, 4, 5, 6]);
  assert.deepEqual(parseGunler("PAZARTESİ"), [1]);
  assert.deepEqual(parseGunler("Cumartesi, Pazar"), [6, 7]);
  assert.deepEqual(parseGunler("salı perşembe"), [2, 4]);
  assert.deepEqual(parseGunler("Carsamba;Persembe"), [3, 4]);
});

test("çalışma günleri: kısaltmalar, aralıklar, sayılar ve kalıplar", () => {
  assert.deepEqual(parseGunler("Pzt-Cum"), [1, 2, 3, 4, 5]);
  assert.deepEqual(parseGunler("Pzt - Cmt"), [1, 2, 3, 4, 5, 6]);
  assert.deepEqual(parseGunler("Pzt., Çar., Cum."), [1, 3, 5]);
  assert.deepEqual(parseGunler("Cts-Paz"), [6, 7]);
  assert.deepEqual(parseGunler("1-5"), [1, 2, 3, 4, 5]);
  assert.deepEqual(parseGunler("5,1,3"), [1, 3, 5]);
  assert.deepEqual(parseGunler("Hafta içi"), [1, 2, 3, 4, 5]);
  assert.deepEqual(parseGunler("her gün"), [1, 2, 3, 4, 5, 6, 7]);
});

test("çalışma günleri: anlaşılmayan ya da ters aralık null", () => {
  assert.equal(parseGunler("Cum-Pzt"), null);
  assert.equal(parseGunler("Pzt-Çar-Cum"), null);
  assert.equal(parseGunler("hergün değil"), null);
  assert.equal(parseGunler("8"), null);
  assert.equal(parseGunler(""), null);
});

const birim = (id: string, ad: string, crm: string | null, tur: ManagedUnit["tur"] = "EKIP"): ManagedUnit => ({
  id,
  crm_birim_id: crm,
  ad,
  tur,
  ust_birim_id: null,
  yonetici: null,
  bosta_esigi_sn: null,
  gunluk_mola_dk: null,
  kisi_sayisi: 0,
});
const units = [birim("u1", "Yazılım", "YZ"), birim("u2", "Destek", "D1"), birim("u3", "Destek", "D2")];
const offices = [{ kod: "IST", ad: "İstanbul ofisi" }] as unknown as ManagedOffice[];

test("tablo: Excel yapıştırması, saat, günler ve tarih çevrilir; hatalar satır satır", () => {
  const metin = [
    "Ad Soyad\tE-posta\tBirim\tOfis\tMesai başlangıç\tMesai bitiş\tÇalışma günleri\tİşe giriş",
    "Ayşe Yılmaz\tayse@firma.test\tYazılım\tist\t8.30\t17:30\tPazartesi-Cuma\t01.12.2026",
    "Can Demir\tcan@firma.test\tDestek\t\t\t\t\t",
    "Ece Ak\tece@firma.test\tD2\t\t\t\tCumartesi\t",
    "Bora\tbora@\tYazılım\t\t\t\t\t",
  ].join("\n");
  const { satirlar, eksik } = toRows(parseTable(metin), units, offices);
  assert.deepEqual(eksik, []);
  assert.deepEqual(satirlar[0]!.kisi, {
    ad_soyad: "Ayşe Yılmaz",
    eposta: "ayse@firma.test",
    birim_id: "u1",
    ofis_kodu: "IST",
    mesai_baslangic: "08:30",
    mesai_bitis: "17:30",
    calisma_gunleri: [1, 2, 3, 4, 5],
    ise_giris: "2026-12-01",
  });
  assert.match(satirlar[1]!.hata ?? "", /birden çok birim/);
  assert.deepEqual(satirlar[2]!.kisi?.calisma_gunleri, [6]);
  assert.equal(satirlar[2]!.kisi?.birim_id, "u3");
  assert.equal(satirlar[3]!.hata, "E-posta geçersiz");
  assert.equal(satirlar[3]!.satir, 5);
});

test("tablo: Türkçe Excel CSV'si (BOM, ;, tırnaklı alan) ve eksik sütun", () => {
  const csv = '﻿Ad Soyad;E-posta;Birim;Ofis\r\n"Yılmaz; Ayşe";ayse@firma.test;YZ;\r\nBora Er;bora@firma.test;Yazilim;İST\r\n';
  const { satirlar } = toRows(parseTable(csv), units, offices);
  assert.equal(satirlar[0]!.kisi?.ad_soyad, "Yılmaz; Ayşe");
  assert.equal(satirlar[0]!.kisi?.birim_id, "u1");
  // Türkçe karaktersiz ad ve büyük İ ile ofis kodu da eşleşir.
  assert.equal(satirlar[1]!.kisi?.birim_id, "u1");
  assert.equal(satirlar[1]!.kisi?.ofis_kodu, "IST");
  assert.deepEqual(toRows(parseTable("Ad Soyad,Birim\nA,YZ"), units, offices).eksik, ["E-posta"]);
});
