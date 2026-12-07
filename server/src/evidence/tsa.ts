/**
 * RFC 3161 zaman damgası: günlük mühürün kökü (SHA-256) bir zaman damgası sunucusuna (TSA) imzalatılır.
 * Damga, kökün o anda var olduğunu bağımsız bir taraf adına kanıtlar; sonradan mühür yeniden üretilse bile
 * damga tarihi geriye götürülemez. Hukuki geçerlilik için 5070 sayılı Kanun kapsamında yetkili bir
 * elektronik sertifika hizmet sağlayıcısının (ör. Kamu SM) zaman damgası kullanılmalıdır (`TSA_URL`).
 *
 * Damga dışarıdan da doğrulanabilir:
 *   openssl ts -verify -digest <kok> -sha256 -in damga.tsr -token_in -CAfile tsa-kok.pem
 */
import { createHash, randomBytes, webcrypto } from "node:crypto";
import * as asn1js from "asn1js";
import * as pkijs from "pkijs";

pkijs.setEngine("node", new pkijs.CryptoEngine({ name: "node", crypto: webcrypto as unknown as Crypto }));

const SHA256_OID = "2.16.840.1.101.3.4.2.1";
const TST_INFO_OID = "1.2.840.113549.1.9.16.1.4";
const SIGNED_DATA_OID = "1.2.840.113549.1.7.2";
const TIMEOUT_MS = 30_000;

export interface TimestampResult {
  /** TimeStampToken (CMS ContentInfo, DER). */
  token: Buffer;
  /** TSA'nın imzaladığı an. */
  zaman: Date;
}

export interface TokenCheck {
  zaman: Date;
  /** İmzalayan TSA sertifikasının konusu. */
  tsa: string;
  /** Güvenilen kök sertifikalar verildiyse zincir de doğrulandı. */
  zincir: boolean;
}

/** `data`nın SHA-256 özeti için zaman damgası ister; yanıtı doğrular (özet, nonce, imza). */
export async function requestTimestamp(url: string, data: Buffer, fetchImpl: typeof fetch = fetch): Promise<TimestampResult> {
  const digest = createHash("sha256").update(data).digest();
  const nonce = randomBytes(8);
  nonce[0] = (nonce[0]! & 0x7f) | 0x40; // pozitif ve baştaki bayt sıfır değil (kodlama kısalmasın)
  const req = new pkijs.TimeStampReq({
    version: 1,
    messageImprint: new pkijs.MessageImprint({
      hashAlgorithm: new pkijs.AlgorithmIdentifier({ algorithmId: SHA256_OID }),
      hashedMessage: new asn1js.OctetString({ valueHex: bytes(digest) }),
    }),
    nonce: new asn1js.Integer({ valueHex: bytes(nonce) }),
    certReq: true,
  });
  const res = await fetchImpl(url, {
    method: "POST",
    headers: { "content-type": "application/timestamp-query", accept: "application/timestamp-reply" },
    body: Buffer.from(req.toSchema().toBER()),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`zaman damgası sunucusu ${res.status} döndü`);
  const resp = pkijs.TimeStampResp.fromBER(bytes(Buffer.from(await res.arrayBuffer())));
  const durum = resp.status.status;
  if (durum !== 0 && durum !== 1) {
    const metin = resp.status.statusStrings?.map((s) => s.valueBlock.value).join("; ");
    throw new Error(`zaman damgası reddedildi (durum ${durum}${metin ? `: ${metin}` : ""})`);
  }
  if (!resp.timeStampToken) throw new Error("zaman damgası yanıtında damga yok");
  const token = Buffer.from(resp.timeStampToken.toSchema().toBER());
  const info = tstInfo(token);
  if (!equalBytes(info.nonce?.valueBlock.valueHexView, nonce)) throw new Error("zaman damgası yanıtının nonce'u isteğinkiyle uyuşmuyor");
  const { zaman } = await verifyTimestampToken(token, data);
  return { token, zaman };
}

/**
 * Damgayı doğrular: içindeki özet `data`nın SHA-256'sı olmalı, imza damgadaki TSA sertifikasıyla geçerli
 * olmalı. `trusted` verilirse TSA sertifikasının bu köklerden birine zincirlendiği de denetlenir. Geçersizse
 * hata atar.
 */
export async function verifyTimestampToken(token: Buffer, data: Buffer, trusted: readonly pkijs.Certificate[] = []): Promise<TokenCheck> {
  const digest = createHash("sha256").update(data).digest();
  const info = tstInfo(token);
  const imprint = info.messageImprint;
  if (imprint.hashAlgorithm.algorithmId !== SHA256_OID || !equalBytes(imprint.hashedMessage.valueBlock.valueHexView, digest)) {
    throw new Error("zaman damgasındaki özet mühürün köküyle uyuşmuyor");
  }
  const signed = signedData(token);
  const sonuc = await signed.verify({ signer: 0, data: bytes(data), checkChain: trusted.length > 0, trustedCerts: [...trusted], extendedMode: true });
  if (!sonuc.signatureVerified) throw new Error(`zaman damgasının imzası geçersiz${sonuc.message ? ` (${sonuc.message})` : ""}`);
  const imzalayan = sonuc.signerCertificate;
  const tsa = imzalayan ? imzalayan.subject.typesAndValues.map((t) => `${t.type}=${t.value.valueBlock.value}`).join(", ") : "";
  return { zaman: info.genTime, tsa, zincir: trusted.length > 0 };
}

/** PEM dosyasındaki sertifikalar (TSA_CA_FILE). */
export function parseCertificates(pem: string): pkijs.Certificate[] {
  return [...pem.matchAll(/-----BEGIN CERTIFICATE-----([\s\S]+?)-----END CERTIFICATE-----/g)].map((m) =>
    pkijs.Certificate.fromBER(bytes(Buffer.from(m[1]!.replace(/\s+/g, ""), "base64"))),
  );
}

export const sha256Hex = (s: string): string => createHash("sha256").update(s, "utf8").digest("hex");

function signedData(token: Buffer): pkijs.SignedData {
  const ci = pkijs.ContentInfo.fromBER(bytes(token));
  if (ci.contentType !== SIGNED_DATA_OID) throw new Error("zaman damgası CMS SignedData değil");
  return new pkijs.SignedData({ schema: ci.content });
}

function tstInfo(token: Buffer): pkijs.TSTInfo {
  const sd = signedData(token);
  if (sd.encapContentInfo.eContentType !== TST_INFO_OID || !sd.encapContentInfo.eContent) throw new Error("zaman damgasında TSTInfo yok");
  return pkijs.TSTInfo.fromBER(octets(sd.encapContentInfo.eContent));
}

/** OctetString'in içeriği (BER'de parçalı gelebilir). */
function octets(o: asn1js.OctetString): ArrayBuffer {
  if (!o.idBlock.isConstructed) return bytes(Buffer.from(o.valueBlock.valueHexView));
  const parts = (o.valueBlock.value as asn1js.OctetString[]).map((p) => Buffer.from(octets(p)));
  return bytes(Buffer.concat(parts));
}

function bytes(b: Buffer): ArrayBuffer {
  return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
}

function equalBytes(a: Uint8Array | undefined, b: Buffer): boolean {
  return !!a && Buffer.from(a).equals(b);
}
