/**
 * S3 ek deposu: nesne kilidi (yönetişim modu) açık bir kovaya karşı. TEST_S3_ENDPOINT tanımlı değilse
 * atlanır (ör. yerel MinIO/RustFS: TEST_S3_ENDPOINT=http://127.0.0.1:59000, TEST_S3_ACCESS_KEY, TEST_S3_SECRET_KEY).
 */
import { randomUUID } from "node:crypto";
import { CreateBucketCommand, DeleteObjectCommand, HeadObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { beforeAll, describe, expect, it } from "vitest";
import { S3Store } from "../src/attachments/store.js";

const endpoint = process.env.TEST_S3_ENDPOINT;

describe.skipIf(!endpoint)("S3 ek deposu (nesne kilidi)", () => {
  const bucket = `gtts-test-${randomUUID().slice(0, 8)}`;
  const creds = { accessKeyId: process.env.TEST_S3_ACCESS_KEY ?? "gtts", secretAccessKey: process.env.TEST_S3_SECRET_KEY ?? "gtts-test-secret" };
  const client = new S3Client({ endpoint, region: "us-east-1", forcePathStyle: true, credentials: creds });
  const store = new S3Store({ endpoint: endpoint!, region: "us-east-1", bucket, ...creds });
  const key = `ekler/2026/12/${randomUUID()}.zst`;
  const kilit = new Date(Date.now() + 365 * 24 * 3600 * 1000);

  beforeAll(async () => {
    await client.send(new CreateBucketCommand({ Bucket: bucket, ObjectLockEnabledForBucket: true }));
  });

  it("yazar, okur ve kilit süresini yönetişim modunda koyar", async () => {
    await store.put(key, Buffer.from("kanıt"), kilit);
    expect((await store.get(key)).toString()).toBe("kanıt");
    const head = await client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
    expect(head.ObjectLockMode).toBe("GOVERNANCE");
    expect(Math.abs(head.ObjectLockRetainUntilDate!.getTime() - kilit.getTime())).toBeLessThan(1000);
  });

  it("aynı anahtarın üzerine yazılamaz; kilitli sürüm silinemez", async () => {
    await expect(store.put(key, Buffer.from("değiştirilmiş"), kilit)).rejects.toThrow();
    const head = await client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
    await expect(client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key, VersionId: head.VersionId }))).rejects.toThrow();
    expect((await store.get(key)).toString()).toBe("kanıt");
  });

  it("nesneleri listeler (yedek aynası)", async () => {
    const keys = [];
    for await (const k of store.list()) keys.push(k);
    expect(keys).toContain(key);
  });

  it("kilit süresi uzatılabilir", async () => {
    const uzun = new Date(kilit.getTime() + 365 * 24 * 3600 * 1000);
    await store.extendRetention(key, uzun);
    const head = await client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
    expect(Math.abs(head.ObjectLockRetainUntilDate!.getTime() - uzun.getTime())).toBeLessThan(1000);
  });

  it("imha: kilidi aşma yetkili hesap bütün sürümleri siler", async () => {
    const k = `ekler/2026/12/${randomUUID()}`;
    await store.put(k, Buffer.from("kişisel"), kilit);
    expect(await store.destroy(k)).toBe(1);
    await expect(store.get(k)).rejects.toThrow();
  });
});
