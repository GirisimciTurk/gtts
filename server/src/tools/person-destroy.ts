/**
 * Kişi bazında imha aracı: ayrılışının üzerinden 6 yıl geçmiş çalışanların verisini ve dosyalarını siler,
 * her kişi için tutanak yazar, boşalan eski ham olay bölümlerini kaldırır. Ayda bir çalıştırılır.
 * Uygulama sunucusunda değil, ayrı imha hesabıyla (dosya imha aracıyla aynı ortam):
 *   IMHA_DATABASE_URL=postgres://gtts_imha_user:…@postgres:5432/gtts
 *   ATTACHMENT_STORE=s3 S3_ENDPOINT=… S3_BUCKET=… S3_ACCESS_KEY_FILE=<imha anahtarı> S3_SECRET_KEY_FILE=…
 *   (ya da ATTACHMENT_STORE=fs ATTACHMENT_DIR=… geliştirmede)
 *   IMHA_OPERATOR="Ad Soyad (imha görevlisi)"
 *   node server/dist/tools/person-destroy.js [--deneme]
 * --deneme: yalnızca saklama süresi dolan kişileri listeler, hiçbir şey silmez.
 */
import { readFile } from "node:fs/promises";
import { userInfo } from "node:os";
import { createDb, createPool } from "../db/client.js";
import { FsStore, S3Store, type DestroyingStore } from "../attachments/store.js";
import { destroyPersons, duePersons } from "../destruction/person.js";

const need = (k: string) => {
  const v = process.env[k];
  if (!v) throw new Error(`${k} tanımlı değil`);
  return v;
};
const secret = async (k: string) => (await readFile(need(k), "utf8")).trim();

const dryRun = process.argv.includes("--deneme");
const pool = createPool(need("IMHA_DATABASE_URL"));
const db = createDb(pool);
try {
  if (dryRun) {
    const due = await duePersons(db, new Date());
    if (due.length === 0) console.log("Saklama süresi dolan çalışan yok.");
    for (const p of due) console.log(`imha edilecek: ${p.crm_personel_id} (ayrılış ${p.ayrilis})`);
  } else {
    const store: DestroyingStore =
      process.env.ATTACHMENT_STORE === "fs"
        ? new FsStore(need("ATTACHMENT_DIR"))
        : new S3Store({
            endpoint: need("S3_ENDPOINT"),
            region: process.env.S3_REGION ?? "us-east-1",
            bucket: need("S3_BUCKET"),
            accessKeyId: await secret("S3_ACCESS_KEY_FILE"),
            secretAccessKey: await secret("S3_SECRET_KEY_FILE"),
          });
    const { kisiler, kaldirilan_bolumler } = await destroyPersons(db, store, process.env.IMHA_OPERATOR ?? userInfo().username);
    if (kisiler.length === 0) console.log("Saklama süresi dolan çalışan yok.");
    for (const k of kisiler) {
      if (k.hata) console.log(`BEKLİYOR ${k.crm_personel_id}: ${k.hata}`);
      else {
        const satir = Object.values(k.silinen).reduce((a, b) => a + b, 0);
        console.log(`imha edildi: ${k.crm_personel_id}, tutanak ${k.tutanak}, ${satir} satır, ${k.dosya_sayisi} dosya (${k.silinen_surum} sürüm)`);
      }
    }
    for (const b of kaldirilan_bolumler) console.log(`boş bölüm kaldırıldı: ${b}`);
    if (kisiler.some((k) => k.hata)) process.exitCode = 1;
  }
} finally {
  await pool.end();
}
