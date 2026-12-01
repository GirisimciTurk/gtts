/**
 * Cihaz CA'sını üretir: `pnpm --filter @gtts/server device-ca <klasör>`
 * (imajda: `node server/dist/tools/device-ca.js <klasör>`).
 *
 * device-ca.pem    → Zaman Servisi (DEVICE_CA_CERT_FILE) ve Caddy (client_auth trust_pool)
 * device-ca-key.pem → yalnızca Zaman Servisi (DEVICE_CA_KEY_FILE); yedeklenmeli, paylaşılmamalı
 *
 * Var olan dosyaların üzerine yazmaz: CA değişirse bütün cihazlar yeniden kaydolmak zorunda kalır.
 */
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { createDeviceCa } from "../auth/device-ca.js";

const dir = process.argv[2];
if (!dir) {
  console.error("Kullanım: device-ca <klasör>");
  process.exit(1);
}
const { certPem, keyPem } = await createDeviceCa();
try {
  await writeFile(path.join(dir, "device-ca-key.pem"), keyPem, { flag: "wx", mode: 0o600 });
  await writeFile(path.join(dir, "device-ca.pem"), certPem, { flag: "wx", mode: 0o644 });
} catch (err) {
  console.error(`yazılamadı: ${(err as Error).message} (var olan CA'nın üzerine yazılmaz)`);
  process.exit(1);
}
console.log(`cihaz CA'sı yazıldı: ${dir}`);
