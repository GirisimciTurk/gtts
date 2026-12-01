/**
 * Cihaz sertifika otoritesi. Şartname v2 → Masaüstü ajanı → Kimlik ve dağıtım;
 * Güvenlik → Kimlik doğrulama ("Cihaz sertifikasıyla mTLS bağlantısı").
 *
 * Ajan kayıt sırasında kendi anahtar çiftini üretir ve bir CSR gönderir; özel anahtar cihazdan
 * hiç çıkmaz. Zaman Servisi CSR'yi bu CA ile imzalar. Sertifikanın konusu (CN) cihaz kimliğidir.
 * TLS istemci doğrulaması ters vekilde (Caddy) yapılır; sunucu vekilin ilettiği sertifikayı
 * yine bu CA'ya göre doğrular ve cihazın devre dışı olup olmadığına bakar (iptal = devices.aktif).
 */
import { createHash, randomBytes } from "node:crypto";
import { x509 } from "./x509.js";

const EC = { name: "ECDSA", namedCurve: "P-256" } as const;
const SIGNING = { name: "ECDSA", hash: "SHA-256" } as const;
const CLIENT_AUTH = "1.3.6.1.5.5.7.3.2";

/** Cihaz sertifikasının geçerlilik süresi. Yenileme uç noktası ayrı bir iştir. */
export const DEVICE_CERT_DAYS = 365;

export interface DeviceCa {
  cert: x509.X509Certificate;
  certPem: string;
  key: CryptoKey;
}

export interface IssuedCertificate {
  certPem: string;
  fingerprint: string;
  notAfter: Date;
}

export class CsrError extends Error {}

/** SHA-256 parmak izi (küçük harf onaltılık), devices.sertifika_parmakizi'nde tutulur. */
export function fingerprint(der: ArrayBuffer | Uint8Array): string {
  return createHash("sha256").update(new Uint8Array(der)).digest("hex");
}

function serial(): string {
  const b = randomBytes(16);
  b[0] = b[0]! & 0x7f; // pozitif seri numarası
  return b.toString("hex");
}

function pemBody(pem: string, label: string): ArrayBuffer {
  const m = new RegExp(`-----BEGIN ${label}-----([\\s\\S]+?)-----END ${label}-----`).exec(pem);
  if (!m) throw new Error(`PEM içinde ${label} bulunamadı`);
  const buf = Buffer.from(m[1]!.replace(/\s+/g, ""), "base64");
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
}

function toPem(der: ArrayBuffer, label: string): string {
  const b64 = Buffer.from(der).toString("base64").replace(/(.{64})/g, "$1\n");
  return `-----BEGIN ${label}-----\n${b64.trimEnd()}\n-----END ${label}-----\n`;
}

/** Yeni bir cihaz CA'sı üretir (ECDSA P-256, 10 yıl). Kurulumda bir kez çalıştırılır. */
export async function createDeviceCa(name = "GTTS Cihaz CA"): Promise<{ certPem: string; keyPem: string }> {
  const keys = (await crypto.subtle.generateKey(EC, true, ["sign", "verify"])) as CryptoKeyPair;
  const now = new Date();
  const cert = await x509.X509CertificateGenerator.createSelfSigned({
    serialNumber: serial(),
    name: `CN=${name}, O=GTTS`,
    notBefore: new Date(now.getTime() - 5 * 60_000),
    notAfter: new Date(now.getTime() + 10 * 365 * 86_400_000),
    signingAlgorithm: SIGNING,
    keys,
    extensions: [
      new x509.BasicConstraintsExtension(true, 0, true),
      new x509.KeyUsagesExtension(x509.KeyUsageFlags.keyCertSign | x509.KeyUsageFlags.cRLSign, true),
      await x509.SubjectKeyIdentifierExtension.create(keys.publicKey),
    ],
  });
  const pkcs8 = await crypto.subtle.exportKey("pkcs8", keys.privateKey);
  return { certPem: cert.toString("pem") + "\n", keyPem: toPem(pkcs8, "PRIVATE KEY") };
}

export async function loadDeviceCa(certPem: string, keyPem: string): Promise<DeviceCa> {
  const cert = new x509.X509Certificate(certPem);
  const key = await crypto.subtle.importKey("pkcs8", pemBody(keyPem, "PRIVATE KEY"), EC, false, ["sign"]);
  return { cert, certPem: cert.toString("pem") + "\n", key };
}

/**
 * CSR'yi doğrular ve cihaz sertifikası verir. CSR'nin konusu yok sayılır; sertifikanın
 * CN'i cihaz kimliğidir. Yalnızca ECDSA P-256 anahtarları kabul edilir.
 */
export async function issueDeviceCertificate(
  ca: DeviceCa,
  csrPem: string,
  deviceId: string,
  now = new Date(),
): Promise<IssuedCertificate> {
  let csr: x509.Pkcs10CertificateRequest;
  try {
    csr = new x509.Pkcs10CertificateRequest(csrPem);
  } catch {
    throw new CsrError("CSR okunamadı");
  }
  if (!(await csr.verify())) throw new CsrError("CSR imzası geçersiz");
  const alg = csr.publicKey.algorithm as EcKeyAlgorithm;
  if (alg.name !== "ECDSA" || alg.namedCurve !== "P-256") {
    throw new CsrError("Yalnızca ECDSA P-256 anahtarları kabul edilir");
  }

  const notAfter = new Date(now.getTime() + DEVICE_CERT_DAYS * 86_400_000);
  const cert = await x509.X509CertificateGenerator.create({
    serialNumber: serial(),
    subject: `CN=${deviceId}, O=GTTS Cihaz`,
    issuer: ca.cert.subject,
    notBefore: new Date(now.getTime() - 5 * 60_000),
    notAfter,
    signingAlgorithm: SIGNING,
    publicKey: csr.publicKey,
    signingKey: ca.key,
    extensions: [
      new x509.BasicConstraintsExtension(false, undefined, true),
      new x509.KeyUsagesExtension(x509.KeyUsageFlags.digitalSignature, true),
      new x509.ExtendedKeyUsageExtension([CLIENT_AUTH], false),
      await x509.SubjectKeyIdentifierExtension.create(csr.publicKey),
      await x509.AuthorityKeyIdentifierExtension.create(ca.cert.publicKey),
    ],
  });
  return { certPem: cert.toString("pem") + "\n", fingerprint: fingerprint(cert.rawData), notAfter };
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Vekilin ilettiği istemci sertifikasını (DER) doğrular: CA imzası, geçerlilik tarihleri ve
 * istemci kimlik doğrulaması kullanımı. Geçerliyse cihaz kimliğini ve parmak izini döner.
 */
export async function verifyDeviceCertificate(
  ca: DeviceCa,
  der: Uint8Array<ArrayBuffer>,
  now = new Date(),
): Promise<{ deviceId: string; fingerprint: string } | null> {
  let cert: x509.X509Certificate;
  try {
    cert = new x509.X509Certificate(der);
  } catch {
    return null;
  }
  if (cert.issuer !== ca.cert.subject) return null;
  if (now < cert.notBefore || now > cert.notAfter) return null;
  if (!(await cert.verify({ publicKey: ca.cert.publicKey, signatureOnly: true }))) return null;
  const eku = cert.getExtension(x509.ExtendedKeyUsageExtension);
  if (!eku?.usages.includes(CLIENT_AUTH)) return null;
  const cn = cert.subjectName.getField("CN")[0];
  if (!cn || !UUID_RE.test(cn)) return null;
  return { deviceId: cn.toLowerCase(), fingerprint: fingerprint(cert.rawData) };
}
