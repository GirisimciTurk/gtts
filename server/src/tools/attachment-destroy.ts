/**
 * İmha aracı: İK'nın onayladığı ek imha emirlerini uygular. Uygulama sunucusunda değil, ayrı imha
 * hesabıyla çalıştırılır:
 *   IMHA_DATABASE_URL=postgres://gtts_imha_user:…@postgres:5432/gtts
 *   ATTACHMENT_STORE=s3 S3_ENDPOINT=… S3_BUCKET=… S3_ACCESS_KEY_FILE=<imha anahtarı> S3_SECRET_KEY_FILE=…
 *   (ya da ATTACHMENT_STORE=fs ATTACHMENT_DIR=… geliştirmede)
 *   IMHA_OPERATOR="Ad Soyad (imha görevlisi)"
 *   node server/dist/tools/attachment-destroy.js
 * Depo anahtarının s3:BypassGovernanceRetention yetkisi olmalıdır; uygulamanın anahtarında bu yetki yoktur.
 */
import { readFile } from "node:fs/promises";
import { userInfo } from "node:os";
import { createDb, createPool } from "../db/client.js";
import { FsStore, S3Store, type DestroyingStore } from "../attachments/store.js";
import { executeDestructions } from "../attachments/destroy.js";

const need = (k: string) => {
  const v = process.env[k];
  if (!v) throw new Error(`${k} tanımlı değil`);
  return v;
};
const secret = async (k: string) => (await readFile(need(k), "utf8")).trim();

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
const pool = createPool(need("IMHA_DATABASE_URL"));
const operator = process.env.IMHA_OPERATOR ?? userInfo().username;
try {
  const results = await executeDestructions(createDb(pool), store, operator);
  if (results.length === 0) console.log("Bekleyen imha emri yok.");
  for (const r of results) {
    console.log(r.hata ? `HATA ${r.emir} (ek ${r.ek}): ${r.hata}` : `imha edildi: ek ${r.ek}, tutanak ${r.emir}, ${r.silinen_surum} sürüm`);
  }
  if (results.some((r) => r.hata)) process.exitCode = 1;
} finally {
  await pool.end();
}
