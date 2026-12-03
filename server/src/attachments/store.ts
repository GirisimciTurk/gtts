/**
 * Ek nesne deposu. Üretimde S3 uyumlu depo (RustFS / MinIO), nesne kilidi yönetişim (governance)
 * modunda: kilit süresi boyunca uygulama hesabı nesneyi değiştiremez ya da silemez. Geliştirme ve
 * testlerde yerel klasör: dosyalar yalnızca bir kez yazılır ve salt okunur bırakılır.
 */
import { dirname, relative, resolve, sep } from "node:path";
import { mkdir, readdir, readFile, writeFile, chmod, unlink } from "node:fs/promises";
import {
  DeleteObjectCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  ListObjectVersionsCommand,
  PutObjectCommand,
  PutObjectRetentionCommand,
  S3Client,
} from "@aws-sdk/client-s3";

export interface ObjectStore {
  /** Yeni nesne yazar; aynı anahtar varsa hata verir. */
  put(key: string, body: Buffer, retainUntil: Date): Promise<void>;
  get(key: string): Promise<Buffer>;
  /** Kilit süresini uzatır (kısaltılamaz). */
  extendRetention(key: string, retainUntil: Date): Promise<void>;
}

/** Bütün nesnelerin anahtarları (yedekleme). Sırası belirsizdir. */
export interface ListingStore {
  list(): AsyncIterable<string>;
  get(key: string): Promise<Buffer>;
}

/** Yalnızca imha hesabıyla: nesnenin bütün sürümlerini kilidi aşarak siler; silinen sürüm sayısını döner. */
export interface DestroyingStore extends ObjectStore {
  destroy(key: string): Promise<number>;
}

export class FsStore implements DestroyingStore, ListingStore {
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

  async *list(): AsyncIterable<string> {
    const root = resolve(this.root);
    let entries;
    try {
      entries = await readdir(root, { recursive: true, withFileTypes: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
      throw err;
    }
    for (const e of entries) {
      if (e.isFile()) yield relative(root, resolve(e.parentPath, e.name)).split(sep).join("/");
    }
  }

  async destroy(key: string): Promise<number> {
    const p = this.path(key);
    await chmod(p, 0o644);
    await unlink(p);
    return 1;
  }
}

export interface S3Options {
  endpoint: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
}

export class S3Store implements DestroyingStore, ListingStore {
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

  async *list(): AsyncIterable<string> {
    let token: string | undefined;
    do {
      const res = await this.client.send(new ListObjectsV2Command({ Bucket: this.o.bucket, ContinuationToken: token }));
      for (const o of res.Contents ?? []) if (o.Key) yield o.Key;
      token = res.IsTruncated ? res.NextContinuationToken : undefined;
    } while (token);
  }

  async extendRetention(key: string, retainUntil: Date): Promise<void> {
    await this.client.send(
      new PutObjectRetentionCommand({ Bucket: this.o.bucket, Key: key, Retention: { Mode: "GOVERNANCE", RetainUntilDate: retainUntil } }),
    );
  }

  /** Yönetişim kilidini aşar (s3:BypassGovernanceRetention yetkisi yalnızca imha anahtarında olmalı). */
  async destroy(key: string): Promise<number> {
    const res = await this.client.send(new ListObjectVersionsCommand({ Bucket: this.o.bucket, Prefix: key }));
    const versions = [...(res.Versions ?? []), ...(res.DeleteMarkers ?? [])].filter((v) => v.Key === key);
    for (const v of versions) {
      await this.client.send(new DeleteObjectCommand({ Bucket: this.o.bucket, Key: key, VersionId: v.VersionId, BypassGovernanceRetention: true }));
    }
    return versions.length;
  }
}

