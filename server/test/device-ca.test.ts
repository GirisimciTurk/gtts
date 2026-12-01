import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  CsrError,
  createDeviceCa,
  issueDeviceCertificate,
  loadDeviceCa,
  verifyDeviceCertificate,
} from "../src/auth/device-ca.js";
import { x509 } from "../src/auth/x509.js";

async function csr(curve: "P-256" | "P-384" = "P-256") {
  const keys = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: curve }, true, ["sign", "verify"])) as CryptoKeyPair;
  const req = await x509.Pkcs10CertificateRequestGenerator.create({
    name: "CN=ajan",
    keys,
    signingAlgorithm: { name: "ECDSA", hash: curve === "P-256" ? "SHA-256" : "SHA-384" },
  });
  return req.toString("pem");
}

const der = (pem: string) => new Uint8Array(new x509.X509Certificate(pem).rawData);

describe("cihaz CA'sı", () => {
  it("CSR'den cihaz sertifikası verir ve doğrular", async () => {
    const ca = await loadDeviceCa(...Object.values(await createDeviceCa()) as [string, string]);
    const deviceId = randomUUID();
    const issued = await issueDeviceCertificate(ca, await csr(), deviceId);
    const v = await verifyDeviceCertificate(ca, der(issued.certPem));
    expect(v).toEqual({ deviceId, fingerprint: issued.fingerprint });
    expect(issued.notAfter.getTime() - Date.now()).toBeGreaterThan(364 * 86_400_000);
  });

  it("başka bir CA'nın sertifikasını ve süresi dolmuşu reddeder", async () => {
    const ca = await loadDeviceCa(...Object.values(await createDeviceCa()) as [string, string]);
    const other = await loadDeviceCa(...Object.values(await createDeviceCa()) as [string, string]);
    const issued = await issueDeviceCertificate(other, await csr(), randomUUID());
    expect(await verifyDeviceCertificate(ca, der(issued.certPem))).toBeNull();

    const own = await issueDeviceCertificate(ca, await csr(), randomUUID());
    expect(await verifyDeviceCertificate(ca, der(own.certPem), new Date(Date.now() + 400 * 86_400_000))).toBeNull();
    expect(await verifyDeviceCertificate(ca, new Uint8Array([1, 2, 3]))).toBeNull();
  });

  it("P-256 dışındaki anahtarları ve bozuk CSR'yi reddeder", async () => {
    const ca = await loadDeviceCa(...Object.values(await createDeviceCa()) as [string, string]);
    await expect(issueDeviceCertificate(ca, await csr("P-384"), randomUUID())).rejects.toBeInstanceOf(CsrError);
    await expect(issueDeviceCertificate(ca, "çöp", randomUUID())).rejects.toBeInstanceOf(CsrError);
  });
});
