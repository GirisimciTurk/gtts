/**
 * Mühür doğrulama aracı: günlük mühürleri (src/evidence/seal.ts) bugünkü veriyle karşılaştırır, zinciri ve
 * zaman damgalarını denetler. Bir kaydın sonradan değiştirilmediğini göstermek için (ör. mahkemeye sunulacak
 * bir günün olayları) çalıştırılır. Yalnızca okur.
 *   DATABASE_URL=postgres://…  [TSA_CA_FILE=tsa-kok.pem]
 *   node server/dist/tools/evidence-verify.js [--from 2026-12-01] [--to 2026-12-31] [--ayrinti]
 * --ayrinti farklı satırların tamamını (çalışan kimliğiyle) yazar. Kurcalanma belirtisi varsa çıkış kodu 1.
 */
import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { createDb, createPool } from "../db/client.js";
import { hasProblems, verifySeals } from "../evidence/seal.js";
import { parseCertificates } from "../evidence/tsa.js";

const { values } = parseArgs({
  options: { from: { type: "string" }, to: { type: "string" }, ayrinti: { type: "boolean", default: false } },
});
const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL tanımlı değil");
const trusted = process.env.TSA_CA_FILE ? parseCertificates(await readFile(process.env.TSA_CA_FILE, "utf8")) : [];
const pool = createPool(url);
try {
  const checks = await verifySeals(createDb(pool), { from: values.from, to: values.to, trusted });
  if (checks.length === 0) console.log("Bu aralıkta mühür yok.");
  let sorunlu = 0;
  for (const c of checks) {
    const damga =
      c.damga.durum === "GECERLI"
        ? `damga ${c.damga.zaman} (${c.damga.zincir ? "zincir doğrulandı" : "kök sertifika verilmedi, zincir denetlenmedi"})`
        : c.damga.durum === "YOK"
          ? "damga yok"
          : `DAMGA GEÇERSİZ: ${c.damga.hata}`;
    const imha = c.farklar.filter((f) => f.durum === "IMHA").length;
    const sorun = hasProblems(c);
    if (sorun) sorunlu++;
    console.log(
      `${c.gun} ${sorun ? "SORUN" : "tamam"} kök ${c.kok.slice(0, 16)}… ${c.zincir ? "" : "ZİNCİR KOPUK "}${c.kok_tutarli ? "" : "KÖK TUTMUYOR "}${damga}` +
        (imha ? `; imha edilen kişilere ait ${imha} satır` : ""),
    );
    for (const f of c.farklar.filter((f) => f.durum !== "IMHA")) {
      const [tur] = f.satir.split(" ");
      console.log(`    ${f.durum} ${values.ayrinti ? f.satir : tur}`);
    }
  }
  if (checks.length) console.log(`${checks.length} gün denetlendi, ${sorunlu} günde sorun var.`);
  if (sorunlu) process.exitCode = 1;
} finally {
  await pool.end();
}
