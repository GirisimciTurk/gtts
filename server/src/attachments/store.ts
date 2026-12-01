/**
 * Ek nesne deposu. Üretimde S3 uyumlu depo (RustFS / MinIO), nesne kilidi yönetişim (governance)
 * modunda: kilit süresi boyunca uygulama hesabı nesneyi değiştiremez ya da silemez. Geliştirme ve
 * testlerde yerel klasör: dosyalar yalnızca bir kez yazılır ve salt okunur bırakılır.
 */
import { mkdir, readFile, writeFile, chmod } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { GetObjectCommand, PutObjectCommand, PutObjectRetentionCommand, S3Client } from "@aws-sdk/client-s3";

export interface ObjectStore {
  /** Yeni nesne yazar; aynı anahtar varsa hata verir. */
  put(key: string, body: Buffer, retainUntil: Date): Promise<void>;
  get(key: string): Promise<Buffer>;
  /** Kilit süresini uzatır (kısaltılamaz). */
  extendRetention(key: string, retainUntil: Date): Promise<void>;
}

export class FsStore implements ObjectStore {
  constructor(private readonly root: string) {}

  private path(key: string): string {
    const p = resolve(this.root, key);
    if (!p.startsWith(resolve(this.root) + "/")) throw new Error(`geçersiz depo anahtarı: ${key}`);
    return p;
  }

  async put(key: string, body: Buffer): Promise<void> {
    const p = this.path(key);
    await mkdir(dirname(p), { recursive: true });
    await writeFile(p, body, { flag: "wx" });
    await chmod(p, 0o444);
  }

  get(key: string): Promise<Buffer> {
    return readFile(this.path(key));
  }

  async extendRetention(): Promise<void> {}
}

export interface S3Options {
  endpoint: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
}

export class S3Store implements ObjectStore {
  private readonly client: S3Client;

  constructor(private readonly o: S3Options) {
    this.client = new S3Client({
      endpoint: o.endpoint,
      region: o.region,
      forcePathStyle: true,
      credentials: { accessKeyId: o.accessKeyId, secretAccessKey: o.secretAccessKey },
    });
  }

  async put(key: string, body: Buffer, retainUntil: Date): Promise<void> {
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.o.bucket,
        Key: key,
        Body: body,
        IfNoneMatch: "*",
        ObjectLockMode: "GOVERNANCE",
        ObjectLockRetainUntilDate: retainUntil,
        ChecksumAlgorithm: "SHA256",
      }),
    );
  }

  async get(key: string): Promise<Buffer> {
    const res = await this.client.send(new GetObjectCommand({ Bucket: this.o.bucket, Key: key }));
    return Buffer.from(await res.Body!.transformToByteArray());
  }

  async extendRetention(key: string, retainUntil: Date): Promise<void> {
    await this.client.send(
      new PutObjectRetentionCommand({ Bucket: this.o.bucket, Key: key, Retention: { Mode: "GOVERNANCE", RetainUntilDate: retainUntil } }),
    );
  }
}

