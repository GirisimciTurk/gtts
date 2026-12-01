/**
 * Ek kovasını nesne kilidi açık olarak oluşturur (yoksa). Nesne kilidi kova oluşturulurken açılmalıdır;
 * sonradan açılamaz. Kurulumda bir kez (compose: bucket-init) çalışır; kova varsa kilidin açık olduğunu denetler.
 *   node server/dist/tools/attachment-bucket.js
 * Ortam: S3_ENDPOINT, S3_REGION, S3_BUCKET, S3_ACCESS_KEY_FILE, S3_SECRET_KEY_FILE.
 */
import { readFile } from "node:fs/promises";
import { CreateBucketCommand, GetObjectLockConfigurationCommand, HeadBucketCommand, S3Client } from "@aws-sdk/client-s3";

const env = (k: string) => {
  const v = process.env[k];
  if (!v) throw new Error(`${k} tanımlı değil`);
  return v;
};
const bucket = env("S3_BUCKET");
const client = new S3Client({
  endpoint: env("S3_ENDPOINT"),
  region: process.env.S3_REGION ?? "us-east-1",
  forcePathStyle: true,
  credentials: {
    accessKeyId: (await readFile(env("S3_ACCESS_KEY_FILE"), "utf8")).trim(),
    secretAccessKey: (await readFile(env("S3_SECRET_KEY_FILE"), "utf8")).trim(),
  },
});

let exists = true;
try {
  await client.send(new HeadBucketCommand({ Bucket: bucket }));
} catch {
  exists = false;
}
if (!exists) {
  await client.send(new CreateBucketCommand({ Bucket: bucket, ObjectLockEnabledForBucket: true }));
  console.log(`kova oluşturuldu (nesne kilidi açık): ${bucket}`);
} else {
  const lock = await client.send(new GetObjectLockConfigurationCommand({ Bucket: bucket })).catch(() => null);
  if (lock?.ObjectLockConfiguration?.ObjectLockEnabled !== "Enabled") {
    console.error(`HATA: ${bucket} kovasında nesne kilidi kapalı. Kova silinip bu araçla yeniden oluşturulmalı.`);
    process.exit(1);
  }
  console.log(`kova hazır (nesne kilidi açık): ${bucket}`);
}
