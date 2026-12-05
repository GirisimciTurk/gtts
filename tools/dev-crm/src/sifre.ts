/**
 * Operatör için şifre kurtarma (deneme sunucusu, README → Deneme ortamı). Ortak deneme şifresi
 * kalktığından (2026-12-05) şifresini unutan ya da hiç şifresi olmayan kişiye ve kimse giremiyorsa
 * ilk yöneticiye konteynerin içinden geçici şifre verilir. Kişi ilk girişte Hesabım'dan kendi şifresini
 * belirler; çalışan deneme CRM'i dosya değişikliğini görüp kişinin açık oturumlarını kapatır.
 *
 *   docker compose exec deneme-crm node_modules/.bin/tsx src/sifre.ts ayse@sirket.com.tr
 *       Yeni şifre gizli sorulur; boş bırakılırsa üretilip ekrana yazılır.
 *   printf '%s\n' "$SIFRE" | docker compose exec -T deneme-crm node_modules/.bin/tsx src/sifre.ts P-0007
 *       Şifre standart girdinin ilk satırından okunur (komut satırına yazılmaz: geçmişte kalmasın).
 *   docker compose exec -T deneme-crm node_modules/.bin/tsx src/sifre.ts --sifresizler > gecici-sifreler.csv
 *       Şifresi olmayan bütün etkin kişilere geçici şifre üretir ve CSV olarak yazar (geçiş için; dosyayı
 *       kişilere tek tek iletip silin).
 *
 * Kişi e-postayla ya da personel numarasıyla verilir. Liste Zaman Servisinden (GET /sync/people, servis
 * token'ı deneme CRM'inin anahtarıyla imzalanır) alınır; Zaman Servisine ulaşılamazsa organizasyon
 * dosyasına (DEV_CRM_DATA_FILE) bakılır. Şifre dosyası: DEV_DIR/sifreler.json.
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { SyncPeopleResponse } from "@gtts/api";
import type { CrmData } from "./data.js";
import { SYNC_CLIENT, issuer, signingKey } from "./keys.js";
import { Passwords, passwordProblem, randomPassword } from "./passwords.js";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const DEV_DIR = process.env.DEV_DIR ?? path.join(ROOT, ".dev");
const ISSUER = (process.env.DEV_CRM_ISSUER ?? `http://localhost:${process.env.DEV_CRM_PORT ?? 9000}`).replace(/\/$/, "");
const API_URL = process.env.DEV_CRM_API_URL?.replace(/\/$/, "");

type Kisi = SyncPeopleResponse["kisiler"][number];

function hata(metin: string): never {
  process.stderr.write(`${metin}\n`);
  process.exit(1);
}

/** Kişi listesi: Zaman Servisinden; ulaşılamazsa organizasyon dosyasından (kaynağı da döner). */
async function kisiler(): Promise<{ liste: Kisi[]; kaynak: string }> {
  if (API_URL) {
    try {
      const issue = issuer(await signingKey(DEV_DIR, false), ISSUER);
      const res = await fetch(`${API_URL}/sync/people`, {
        headers: { authorization: `Bearer ${await issue(SYNC_CLIENT, { azp: SYNC_CLIENT }, "5m")}` },
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) throw new Error(`GET /sync/people → ${res.status}`);
      return { liste: ((await res.json()) as SyncPeopleResponse).kisiler, kaynak: "Zaman Servisi" };
    } catch (e) {
      process.stderr.write(`Zaman Servisinden kişi listesi alınamadı (${e instanceof Error ? e.message : e}); organizasyon dosyasına bakılıyor.\n`);
    }
  }
  const dosya = process.env.DEV_CRM_DATA_FILE;
  if (!dosya || !existsSync(dosya)) hata("Kişi listesi yok: Zaman Servisine ulaşılamadı ve DEV_CRM_DATA_FILE tanımlı değil.");
  const data = JSON.parse(readFileSync(dosya, "utf8")) as CrmData;
  return {
    liste: data.personel.map((p) => ({ crm_personel_id: p.crm_personel_id, eposta: p.eposta, ad_soyad: p.ad_soyad, aktif: p.aktif })),
    kaynak: "organizasyon dosyası",
  };
}

/** Standart girdiden bir satır; uçbirimde yazılanı göstermeden. */
async function satirOku(soru: string): Promise<string> {
  const stdin = process.stdin;
  if (!stdin.isTTY) {
    const parcalar: Buffer[] = [];
    for await (const p of stdin) parcalar.push(p as Buffer);
    return Buffer.concat(parcalar).toString("utf8").split(/\r?\n/, 1)[0] ?? "";
  }
  process.stderr.write(soru);
  stdin.setRawMode(true);
  stdin.resume();
  return new Promise((resolve) => {
    let s = "";
    const oku = (b: Buffer) => {
      for (const c of b.toString("utf8")) {
        if (c === "\r" || c === "\n") {
          stdin.setRawMode(false);
          stdin.pause();
          stdin.off("data", oku);
          process.stderr.write("\n");
          return resolve(s);
        }
        if (c === "\u0003") {
          stdin.setRawMode(false);
          process.stderr.write("\n");
          process.exit(130);
        }
        if (c === "\u007f" || c === "\b") s = s.slice(0, -1);
        else if (c >= " ") s += c;
      }
    };
    stdin.on("data", oku);
  });
}

const csv = (v: string) => (/[;"\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);

async function main() {
  const arg = process.argv[2]?.trim();
  if (!arg || arg === "-h" || arg === "--help") {
    process.stderr.write(
      "Kullanım: tsx src/sifre.ts <e-posta | personel no>   (yeni şifre standart girdiden; boşsa üretilir)\n" +
        "          tsx src/sifre.ts --sifresizler            (şifresi olmayan etkin herkese geçici şifre, CSV)\n",
    );
    process.exit(arg ? 0 : 2);
  }
  const passwords = new Passwords(path.join(DEV_DIR, "sifreler.json"));
  await passwords.load();
  const { liste, kaynak } = await kisiler();

  if (arg === "--sifresizler") {
    const hedefler = liste.filter((k) => k.aktif && !passwords.has(k.crm_personel_id));
    const satirlar = [["Ad Soyad", "E-posta", "Personel no", "Geçici şifre"]];
    for (const k of hedefler) {
      const sifre = randomPassword();
      await passwords.set(k.crm_personel_id, sifre, true);
      satirlar.push([k.ad_soyad ?? "", k.eposta ?? "", k.crm_personel_id, sifre]);
    }
    // Excel'in Türkçe sürümü için: UTF-8 BOM ve `;`.
    process.stdout.write("﻿" + satirlar.map((s) => s.map(csv).join(";")).join("\r\n") + "\r\n");
    process.stderr.write(`${hedefler.length} kişiye geçici şifre verildi (kaynak: ${kaynak}). Dosyayı kişilere tek tek iletip silin.\n`);
    return;
  }

  const anahtar = arg.toLowerCase();
  const kisi = liste.find((k) => (arg.includes("@") ? k.eposta?.toLowerCase() === anahtar : k.crm_personel_id.toLowerCase() === anahtar));
  if (!kisi) hata(`Kişi bulunamadı: ${arg} (kaynak: ${kaynak})`);
  if (!kisi.aktif) hata(`${kisi.ad_soyad ?? kisi.crm_personel_id} etkin bir çalışan değil; şifre verilmedi.`);

  let sifre = await satirOku(`${kisi.ad_soyad ?? kisi.crm_personel_id} için yeni geçici şifre (boş bırakırsan üretilir): `);
  const uretildi = sifre === "";
  if (uretildi) sifre = randomPassword();
  const sorun = passwordProblem(sifre);
  if (sorun) hata(sorun);
  await passwords.set(kisi.crm_personel_id, sifre, true);
  if (uretildi) process.stdout.write(`${sifre}\n`);
  process.stderr.write(
    `${kisi.ad_soyad ?? ""} (${kisi.crm_personel_id}) için geçici şifre kaydedildi${uretildi ? " (yukarıda)" : ""}. ` +
      "Açık oturumları kapanır; kişi ilk girişte Hesabım'dan kendi şifresini belirler.\n",
  );
}

await main();
