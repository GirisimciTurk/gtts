/**
 * Ek deposu hesaplarının yetkileri (deploy/rustfs/*-policy.json): uygulama anahtarı yazar, okur ve kilidi
 * uzatır ama silemez; imha anahtarı yazamaz ama kilidi aşıp bütün sürümleri siler.
 * TEST_S3_ENDPOINT ve TEST_S3_POLICIES tanımlı değilse atlanır. Hesaplar önce kurulur:
 *   server/test/helpers/s3-policies.sh http://127.0.0.1:59000 gtts gtts-test-secret
 */
import { randomUUID } from "node:crypto";
import { DeleteObjectCommand, HeadObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { describe, expect, it } from "vitest";
import { S3Store } from "../src/attachments/store.js";

const endpoint = process.env.TEST_S3_ENDPOINT;
const BUCKET = "gtts-ekler";

describe.skipIf(!endpoint || !process.env.TEST_S3_POLICIES)("ek deposu hesapları (politikalar)", () => {
  const app = { accessKeyId: "gtts-app", secretAccessKey: "gtts-app-test-secret" };
  const imha = { accessKeyId: "gtts-imha", secretAccessKey: "gtts-imha-test-secret" };
  const store = (c: typeof app) => new S3Store({ endpoint: endpoint!, region: "us-east-1", bucket: BUCKET, ...c });
  const client = (c: typeof app) => new S3Client({ endpoint, region: "us-east-1", forcePathStyle: true, credentials: c });
  const kilit = () => new Date(Date.now() + 365 * 24 * 3600 * 1000);
  const accessDenied = expect.objectContaining({ name: "AccessDenied" });

  it("uygulama anahtarı yazar, okur ve kilidi uzatır", async () => {
    const key = `ekler/test/${randomUUID()}`;
    await store(app).put(key, Buffer.from("kanıt"), kilit());
    expect((await store(app).get(key)).toString()).toBe("kanıt");
    const uzun = new Date(Date.now() + 2 * 365 * 24 * 3600 * 1000);
    await store(app).extendRetention(key, uzun);
    const head = await client(app).send(new HeadObjectCommand({ Bucket: BUCKET, Key: key }));
    expect(head.ObjectLockMode).toBe("GOVERNANCE");
    expect(Math.abs(head.ObjectLockRetainUntilDate!.getTime() - uzun.getTime())).toBeLessThan(1000);
  });

  it("uygulama anahtarı silemez: ne silme işareti, ne sürüm silme, ne kilidi aşma", async () => {
    const key = `ekler/test/${randomUUID()}`;
    await store(app).put(key, Buffer.from("kanıt"), kilit());
    const { VersionId } = await client(app).send(new HeadObjectCommand({ Bucket: BUCKET, Key: key }));
    await expect(client(app).send(new DeleteObjectCommand({ Bucket: BUCKET, Key: key }))).rejects.toEqual(accessDenied);
    await expect(
      client(app).send(new DeleteObjectCommand({ Bucket: BUCKET, Key: key, VersionId, BypassGovernanceRetention: true })),
    ).rejects.toEqual(accessDenied);
    await expect(store(app).destroy(key)).rejects.toEqual(accessDenied);
    expect((await store(app).get(key)).toString()).toBe("kanıt");
  });

  it("imha anahtarı yazamaz; kilitli eki bütün sürümleriyle siler", async () => {
    await expect(store(imha).put(`ekler/test/${randomUUID()}`, Buffer.from("x"), kilit())).rejects.toEqual(accessDenied);
    const key = `ekler/test/${randomUUID()}`;
    await store(app).put(key, Buffer.from("kişisel"), kilit());
    expect(await store(imha).destroy(key)).toBe(1);
    await expect(store(app).get(key)).rejects.toThrow();
  });
});
