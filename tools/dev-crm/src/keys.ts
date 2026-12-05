/**
 * Deneme CRM'inin imza anahtarı (DEV_DIR/crm-signing-key.json) ve token üretimi. Çalışan CRM (main.ts)
 * ve kurtarma komutu (sifre.ts: kişi listesini Zaman Servisinden servis token'ıyla alır) ortak kullanır.
 */
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { SignJWT, exportJWK, generateKeyPair, importJWK, type CryptoKey, type JWK } from "jose";

export const AUDIENCE = "gtts-zaman-servisi";
/** CRM servis hesabı (client credentials): /sync/employees ve /sync/people için. */
export const SYNC_CLIENT = "crm-sync";

export interface Signer {
  key: CryptoKey | Uint8Array;
  publicJwk: JWK;
}

/** Anahtarı okur; yoksa `olustur` ise üretip yazar, değilse hata verir. */
export async function signingKey(dir: string, olustur = true): Promise<Signer> {
  const p = path.join(dir, "crm-signing-key.json");
  if (existsSync(p)) {
    const jwk = JSON.parse(await readFile(p, "utf8")) as JWK;
    const { d: _d, ...pub } = jwk;
    return { key: await importJWK(jwk, "ES256"), publicJwk: pub };
  }
  if (!olustur) throw new Error(`${p} yok: deneme CRM'i bu klasörle hiç çalışmamış`);
  const { privateKey, publicKey } = await generateKeyPair("ES256", { extractable: true });
  const jwk = { ...(await exportJWK(privateKey)), kid: randomBytes(8).toString("base64url"), alg: "ES256", use: "sig" };
  await writeFile(p, JSON.stringify(jwk), { mode: 0o600 });
  return { key: privateKey, publicJwk: { ...(await exportJWK(publicKey)), kid: jwk.kid, alg: "ES256", use: "sig" } };
}

export type Issue = (sub: string, claims: Record<string, unknown>, ttl: string) => Promise<string>;

export function issuer(signer: Signer, iss: string): Issue {
  return (sub, claims, ttl) =>
    new SignJWT(claims)
      .setProtectedHeader({ alg: "ES256", kid: signer.publicJwk.kid! })
      .setIssuer(iss)
      .setAudience(AUDIENCE)
      .setSubject(sub)
      .setIssuedAt()
      .setExpirationTime(ttl)
      .sign(signer.key);
}
