/**
 * Ek içeriği: tür tanıma (uzantıya değil içeriğe bakılır), depoya yazım biçimi ve geri çözme.
 * Belgeler zstd ile kayıpsız sıkıştırılır; sağlık raporu ayrı anahtarla AES-256-GCM ile şifrelenir.
 * SHA-256 özeti her zaman ham dosya üzerinden hesaplanır.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { zstdCompressSync, zstdDecompressSync } from "node:zlib";

export const MAX_BYTES = 25 * 1024 * 1024;

export type Kind = "image/jpeg" | "image/png" | "image/heic" | "application/pdf" | DocxXlsx;
type DocxXlsx = "application/vnd.openxmlformats-officedocument.wordprocessingml.document" | "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

const HEIC_BRANDS = new Set(["heic", "heix", "hevc", "heim", "heis", "mif1", "msf1"]);

/** Desteklenen türler: JPG, PNG, HEIC, PDF, DOCX, XLSX. Tanınmazsa null. */
export function sniff(data: Buffer, fileName: string): Kind | null {
  const ext = fileName.toLowerCase().split(".").pop() ?? "";
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return "image/jpeg";
  if (data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (data.subarray(0, 5).toString("latin1") === "%PDF-") return "application/pdf";
  if (data.subarray(4, 8).toString("latin1") === "ftyp" && HEIC_BRANDS.has(data.subarray(8, 12).toString("latin1"))) return "image/heic";
  if (data.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04]))) {
    const body = data.toString("latin1");
    if (ext === "docx" && body.includes("word/")) return "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
    if (ext === "xlsx" && body.includes("xl/")) return "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
  }
  return null;
}

export const isImage = (k: Kind) => k.startsWith("image/");
export const sha256 = (data: Buffer) => createHash("sha256").update(data).digest("hex");

const MAGIC = Buffer.from("GTE1");

/** Depoya yazılacak bayt dizisi ve anahtar soneki. */
export function encode(data: Buffer, kind: Kind, aad: string, key: Buffer | null): { body: Buffer; suffix: string } {
  let body = data;
  let suffix = "";
  if (!isImage(kind)) {
    body = zstdCompressSync(body);
    suffix += ".zst";
  }
  if (key) {
    const nonce = randomBytes(12);
    const c = createCipheriv("aes-256-gcm", key, nonce);
    c.setAAD(Buffer.from(aad));
    body = Buffer.concat([MAGIC, nonce, c.update(body), c.final(), c.getAuthTag()]);
    suffix += ".enc";
  }
  return { body, suffix };
}

export function decode(stored: Buffer, storeKey: string, aad: string, key: Buffer | null): Buffer {
  let body = stored;
  if (storeKey.endsWith(".enc")) {
    if (!key) throw new Error("özel nitelikli ek anahtarı tanımlı değil");
    if (!body.subarray(0, 4).equals(MAGIC)) throw new Error("şifreli ek biçimi tanınmadı");
    const nonce = body.subarray(4, 16);
    const tag = body.subarray(body.length - 16);
    const d = createDecipheriv("aes-256-gcm", key, nonce);
    d.setAAD(Buffer.from(aad));
    d.setAuthTag(tag);
    body = Buffer.concat([d.update(body.subarray(16, body.length - 16)), d.final()]);
  }
  if (storeKey.replace(/\.enc$/, "").endsWith(".zst")) body = zstdDecompressSync(body);
  return body;
}
