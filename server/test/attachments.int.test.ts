/**
 * Ekler: yükleme, tür tanıma, virüs taraması (sahte clamd), görünürlük (RLS), indirme ve erişim kaydı,
 * doğrulama, sağlık raporunun ayrı anahtarla şifrelenmesi, geri çekme. Depo geçici klasördür.
 * TEST_DATABASE_URL tanımlı değilse atlanır; veritabanı sıfırlanır.
 */
import { randomBytes, randomUUID, createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { CompanyPool, createDb } from "../src/db/client.js";
import { migrate } from "../src/db/migrate.js";
import { FsStore } from "../src/attachments/store.js";
import { ClamdScanner } from "../src/attachments/scanner.js";
import { extendAttachmentLocks } from "../src/jobs/attachment-retention.js";
import { executeDestructions } from "../src/attachments/destroy.js";
import { createTestAuth, registerDevice, type TestAuth } from "./helpers/auth.js";

const url = process.env.TEST_DATABASE_URL;

/** clamd INSTREAM taklidi: içerikte "EICAR" geçerse zararlı der. */
function fakeClamd(): Promise<{ server: Server; port: number }> {
  return new Promise((resolve) => {
    const server = createServer((sock) => {
      let buf = Buffer.alloc(0);
      sock.on("data", (d: Buffer) => {
        buf = Buffer.concat([buf, d]);
        const head = "zINSTREAM\0".length;
        if (buf.length < head) return;
        let off = head;
        const chunks: Buffer[] = [];
        while (off + 4 <= buf.length) {
          const len = buf.readUInt32BE(off);
          if (len === 0) {
            const body = Buffer.concat(chunks);
            sock.end(body.includes("EICAR") ? "stream: Eicar-Test-Signature FOUND\0" : "stream: OK\0");
            return;
          }
          if (off + 4 + len > buf.length) return;
          chunks.push(buf.subarray(off + 4, off + 4 + len));
          off += 4 + len;
        }
      });
    });
    server.listen(0, "127.0.0.1", () => resolve({ server, port: (server.address() as { port: number }).port }));
  });
}

function multipart(fileName: string, data: Buffer) {
  const boundary = `----gtts${randomUUID()}`;
  const head = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="dosya"; filename="${fileName}"\r\nContent-Type: application/octet-stream\r\n\r\n`);
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
  return { payload: Buffer.concat([head, data, tail]), contentType: `multipart/form-data; boundary=${boundary}` };
}

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), randomBytes(200)]);
const PDF = Buffer.from(`%PDF-1.4\n${"teklif ".repeat(500)}\n%%EOF`);

describe.skipIf(!url)("ekler", () => {
  let pool: pg.Pool;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let auth: TestAuth;
  let dir: string;
  let clamd: { server: Server; port: number };
  const kisiler = ["ali", "ayse", "lider", "can", "ik"] as const;
  const id = Object.fromEntries(kisiler.map((k) => [k, randomUUID()])) as Record<(typeof kisiler)[number], string>;
  const gorev = randomUUID();
  const rapor = randomUUID();
  const IK = { roller: ["IK"] };

  const token = (kim: string, claims?: object) => auth.userToken(kim, claims as Record<string, unknown>);
  const upload = async (kim: string, tur: string, kayit: string, fileName: string, data: Buffer) => {
    const { payload, contentType } = multipart(fileName, data);
    return app.inject({
      method: "POST",
      url: `/api/v1/attachments?kayit_turu=${tur}&kayit_id=${kayit}`,
      headers: { authorization: `Bearer ${await token(kim)}`, "content-type": contentType },
      payload,
    });
  };
  const get = async (kim: string, path: string, claims?: object) =>
    app.inject({ method: "GET", url: `/api/v1${path}`, headers: { authorization: `Bearer ${await token(kim, claims)}` } });
  const post = async (kim: string, path: string) =>
    app.inject({ method: "POST", url: `/api/v1${path}`, headers: { authorization: `Bearer ${await token(kim)}` }, payload: {} });

  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: url });
    await admin.connect();
    await admin.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await admin.end();
    await migrate(url!, () => {});
    pool = new CompanyPool({ connectionString: url });
    for (const k of kisiler) await pool.query(`INSERT INTO employees (id, crm_personel_id, ad_soyad) VALUES ($1, $2, $2)`, [id[k], k]);
    const [a, b] = [randomUUID(), randomUUID()];
    await pool.query(`INSERT INTO org_units (id, ad, tur, yonetici_id) VALUES ($1, 'A', 'EKIP', $3), ($2, 'B', 'EKIP', NULL)`, [a, b, id.lider]);
    for (const [e, u] of [[id.ali, a], [id.ayse, a], [id.lider, a], [id.can, b]] as const) {
      await pool.query(`INSERT INTO unit_memberships (employee_id, unit_id, baslangic) VALUES ($1, $2, '2026-01-01')`, [e, u]);
    }
    await pool.query(`INSERT INTO tasks (id, atanan_id, olusturan_id, baslik) VALUES ($1, $2, $3, 'Teklif')`, [gorev, id.ali, id.lider]);
    await pool.query(
      `INSERT INTO leave_requests (id, employee_id, leave_type_id, baslangic, bitis, durum, talep_eden) VALUES ($1, $2, 6, now(), now() + interval '1 day', 'BEKLIYOR', $2)`,
      [rapor, id.ali],
    );
    dir = await mkdtemp(join(tmpdir(), "gtts-ekler-"));
    clamd = await fakeClamd();
    auth = await createTestAuth();
    app = await buildApp(createDb(pool), { logger: false }, {
      userAuth: auth.userAuth,
      agentAuth: auth.agentAuth,
      attachments: { store: new FsStore(dir), scanner: new ClamdScanner("127.0.0.1", clamd.port), specialKey: randomBytes(32) },
    });
  });

  afterAll(async () => {
    await app?.close();
    await pool?.end();
    clamd?.server.close();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  let ek: { id: string; sha256: string };

  it("görev eki: özet ham dosyadan, belge sıkıştırılarak salt okunur yazılır", async () => {
    const res = await upload("ali", "GOREV", gorev, "teklif.pdf", PDF);
    expect(res.statusCode).toBe(201);
    ek = res.json();
    expect(res.json()).toMatchObject({ mime: "application/pdf", boyut_bayt: PDF.length, durum: "AKTIF", ozel_nitelikli: false, geri_cekilebilir: true, kaynak: "CRM" });
    expect(ek.sha256).toBe(createHash("sha256").update(PDF).digest("hex"));
    const { rows } = await pool.query(`SELECT depo_anahtari, kilit_bitis > now() + interval '364 days' AS kilitli FROM attachments WHERE id = $1`, [ek.id]);
    expect(rows[0].depo_anahtari).toMatch(/^ekler\/\d{4}\/\d{2}\/.+\.zst$/);
    expect(rows[0].kilitli).toBe(true);
    expect((await readFile(join(dir, rows[0].depo_anahtari))).length).toBeLessThan(PDF.length);
  });

  it("görünürlük: ekip arkadaşı ve yönetici görür, başka ekip görmez; indirme erişim kaydına yazılır", async () => {
    expect((await get("ayse", `/attachments?kayit_turu=GOREV&kayit_id=${gorev}`)).json().ekler).toHaveLength(1);
    expect((await get("can", `/attachments?kayit_turu=GOREV&kayit_id=${gorev}`)).json().ekler).toEqual([]);
    expect((await get("can", `/attachments/${ek.id}`)).statusCode).toBe(404);
    const dl = await get("lider", `/attachments/${ek.id}`);
    expect(dl.statusCode).toBe(200);
    expect(dl.rawPayload.equals(PDF)).toBe(true);
    expect(dl.headers["content-type"]).toBe("application/pdf");
    const v = (await get("ali", `/attachments/${ek.id}/verify`)).json();
    expect(v).toMatchObject({ eslesiyor: true, sha256_kayitli: ek.sha256, sha256_hesaplanan: ek.sha256 });
    // Bir indirme ve bu doğrulamanın kendisi.
    expect(v.erisimler.map((e: { kapsam: string }) => e.kapsam)).toEqual(["İndirme", "Doğrulama"]);
    const pdf = await get("ali", `/attachments/${ek.id}/verify.pdf`);
    expect(pdf.statusCode).toBe(200);
    expect(pdf.headers["content-type"]).toBe("application/pdf");
    expect(pdf.rawPayload.subarray(0, 5).toString()).toBe("%PDF-");
    if (process.env.GTTS_PDF_OUT) await import("node:fs/promises").then((fs) => fs.writeFile(process.env.GTTS_PDF_OUT!, pdf.rawPayload));
  });

  it("tür, yetki ve boyut denetlenir", async () => {
    expect((await upload("ali", "GOREV", gorev, "not.txt", Buffer.from("düz metin"))).statusCode).toBe(415);
    expect((await upload("can", "GOREV", gorev, "a.png", PNG)).statusCode).toBe(403);
    expect((await upload("ali", "SAHA", randomUUID(), "a.png", PNG)).statusCode).toBe(404);
    expect((await upload("ali", "IZIN", rapor, "a.png", PNG)).statusCode).toBe(400); // rapor RAPOR türüyle
    expect((await upload("ali", "GOREV", gorev, "buyuk.pdf", Buffer.concat([PDF, Buffer.alloc(26 * 1024 * 1024)]))).statusCode).toBe(413);
  });

  it("sağlık raporu ayrı anahtarla şifrelenir; yönetici göremez, İK görür", async () => {
    const res = await upload("ali", "RAPOR", rapor, "rapor.png", PNG);
    expect(res.statusCode).toBe(201);
    const r = res.json();
    expect(r.ozel_nitelikli).toBe(true);
    const { rows } = await pool.query(`SELECT depo_anahtari FROM attachments WHERE id = $1`, [r.id]);
    expect(rows[0].depo_anahtari).toMatch(/\.enc$/);
    const stored = await readFile(join(dir, rows[0].depo_anahtari));
    expect(stored.includes(PNG.subarray(0, 8))).toBe(false);
    expect((await get("lider", `/attachments/${r.id}`)).statusCode).toBe(404);
    const ik = await get("ik", `/attachments/${r.id}`, IK);
    expect(ik.rawPayload.equals(PNG)).toBe(true);
  });

  it("zararlı dosya karantinaya alınır ve indirilemez", async () => {
    const res = await upload("ali", "GOREV", gorev, "kotu.pdf", Buffer.from("%PDF-1.4 EICAR test"));
    expect(res.statusCode).toBe(422);
    const { rows } = await pool.query(`SELECT id, depo_anahtari FROM attachments WHERE durum = 'KARANTINA'`);
    expect(rows).toHaveLength(1);
    expect(rows[0].depo_anahtari).toMatch(/^karantina\//);
    expect((await get("ali", `/attachments/${rows[0].id}`)).statusCode).toBe(410);
  });

  it("yalnızca yükleyen 24 saat içinde geri çeker; dosya silinmez", async () => {
    expect((await post("lider", `/attachments/${ek.id}/withdraw`)).statusCode).toBe(403);
    const res = await post("ali", `/attachments/${ek.id}/withdraw`);
    expect(res.json()).toMatchObject({ durum: "GERI_CEKILDI", geri_cekilebilir: false });
    expect((await post("ali", `/attachments/${ek.id}/withdraw`)).statusCode).toBe(409);
    expect((await get("lider", `/attachments/${ek.id}`)).statusCode).toBe(410);
    expect((await readdir(join(dir, "ekler"), { recursive: true })).some((f) => String(f).includes(ek.id))).toBe(true);
    const { rows } = await pool.query(`SELECT islem FROM audit_log WHERE hedef = $1 ORDER BY id`, [`attachment:${ek.id}`]);
    expect(rows.map((r) => r.islem)).toEqual(["EK_YUKLE", "EK_GERI_CEK"]);
  });

  describe("ajan üzerinden", () => {
    it("akşam raporuna tarihle ek; istemcinin çekim zamanı; kendi eklerini listeler ve geri çeker", async () => {
      const cihaz = await registerDevice(app, auth, "ali");
      const { payload, contentType } = multipart("ekran.png", PNG);
      const cekim = "2026-11-01T09:00:00.000Z";
      const res = await app.inject({
        method: "POST",
        url: `/api/v1/agent/attachments?kayit_turu=GUNLUK_RAPOR&tarih=bugun&cekim_zamani=${cekim}`,
        headers: { ...cihaz.headers, "content-type": contentType },
        payload,
      });
      expect(res.statusCode).toBe(201);
      expect(res.json()).toMatchObject({ kaynak: "AJAN", kayit_turu: "GUNLUK_RAPOR", cekim_zamani: cekim, cekim_farki_uyarisi: true });
      const { rows } = await pool.query(`SELECT a.device_id = $2 AS cihaz, p.employee_id FROM attachments a JOIN daily_plans p ON p.id = a.kayit_id WHERE a.id = $1`, [res.json().id, cihaz.deviceId]);
      expect(rows[0]).toEqual({ cihaz: true, employee_id: id.ali });

      const liste = await app.inject({ method: "GET", url: "/api/v1/agent/attachments?kayit_turu=GUNLUK_RAPOR&tarih=bugun", headers: cihaz.headers });
      expect(liste.json().ekler.map((e: { id: string }) => e.id)).toEqual([res.json().id]);
      // Başkasının görevine ajan üzerinden ek yüklenemez; ekip arkadaşının ekleri ajanda listelenmez.
      const baska = await registerDevice(app, auth, "ayse");
      const g = await app.inject({ method: "GET", url: `/api/v1/agent/attachments?kayit_turu=GOREV&kayit_id=${gorev}`, headers: baska.headers });
      expect(g.json().ekler).toEqual([]);
      const geri = await app.inject({ method: "POST", url: `/api/v1/agent/attachments/${res.json().id}/withdraw`, headers: cihaz.headers });
      expect(geri.json().durum).toBe("GERI_CEKILDI");
      expect((await app.inject({ method: "POST", url: `/api/v1/agent/attachments/${res.json().id}/withdraw`, headers: baska.headers })).statusCode).toBe(404);
    });
  });

  describe("kilit süresi", () => {
    it("yaklaşan kilit 1 yıl uzar; ayrılan çalışanınki ayrılış + 6 yıla sabitlenir; uzak kilide dokunulmaz", async () => {
      const ayrilan = randomUUID();
      await pool.query(`INSERT INTO employees (id, crm_personel_id, ayrilis, aktif) VALUES ($1, 'ayrilan', '2026-06-30', false)`, [ayrilan]);
      const ek = async (emp: string, kilit: string) => {
        const eid = randomUUID();
        await pool.query(
          `INSERT INTO attachments (id, kayit_turu, kayit_id, employee_id, yukleyen, dosya_adi, mime, boyut_bayt, sha256, depo_anahtari, kilit_bitis)
           VALUES ($1, 'GOREV', $2, $3, $3, 'x.pdf', 'application/pdf', 1, repeat('0', 64), $4, $5)`,
          [eid, randomUUID(), emp, `ekler/test/${eid}`, kilit],
        );
        return eid;
      };
      const now = new Date("2026-12-02T10:00:00Z");
      const yakin = await ek(id.can, "2026-12-20T00:00:00Z");
      const uzak = await ek(id.can, "2027-10-01T00:00:00Z");
      const eski = await ek(ayrilan, "2027-01-01T00:00:00Z");
      const cagrilar: [string, Date][] = [];
      const store = { put: async () => {}, get: async () => Buffer.alloc(0), extendRetention: async (k: string, d: Date) => void cagrilar.push([k, d]) };
      const r = await extendAttachmentLocks(createDb(pool), store, now);
      const kilit = async (eid: string) => (await pool.query(`SELECT kilit_bitis FROM attachments WHERE id = $1`, [eid])).rows[0].kilit_bitis.toISOString();
      expect(await kilit(yakin)).toBe("2027-12-02T10:00:00.000Z");
      expect(await kilit(uzak)).toBe("2027-10-01T00:00:00.000Z");
      expect((await kilit(eski)).startsWith("2032-06-")).toBe(true);
      expect(cagrilar.map((c) => c[0])).toEqual(expect.arrayContaining([`ekler/test/${yakin}`, `ekler/test/${eski}`]));
      expect(r.hatali).toBe(0);
      // İkinci çalıştırma bir şey yapmaz.
      expect((await extendAttachmentLocks(createDb(pool), store, now)).uzatilan).toBe(0);
    });
  });

  describe("kalıcı silme", () => {
    it("İK emri verir; imha hesabı bütün sürümleri siler, eki IMHA yapar ve tutanak üretir", async () => {
      const ekId = (await upload("ali", "GOREV", gorev, "kisisel.png", PNG)).json().id;
      const destroy = async (kim: string, claims?: object) =>
        app.inject({
          method: "POST",
          url: `/api/v1/attachments/${ekId}/destroy`,
          headers: { authorization: `Bearer ${await token(kim, claims)}` },
          payload: { gerekce: "Yanlışlıkla yüklenen kişisel fotoğraf" },
        });
      expect((await destroy("lider")).statusCode).toBe(403);
      const emir = await destroy("ik", IK);
      expect(emir.statusCode).toBe(201);
      expect(emir.json()).toMatchObject({ durum: "ONAYLANDI", dosya_adi: "kisisel.png", tutanak: null });
      expect((await destroy("ik", IK)).statusCode).toBe(409);

      const { rows: [{ depo_anahtari }] } = await pool.query(`SELECT depo_anahtari FROM attachments WHERE id = $1`, [ekId]);
      // İmha aracı gtts_imha rolüyle çalışır: yetkiler gerçekten bu rolle denenir.
      const imhaPool = new CompanyPool({ connectionString: url, options: "-c role=gtts_imha" });
      try {
        const sonuc = await executeDestructions(createDb(imhaPool), new FsStore(dir), "test görevlisi");
        expect(sonuc).toEqual([{ emir: emir.json().id, ek: ekId, silinen_surum: 1 }]);
      } finally {
        await imhaPool.end();
      }
      await expect(readFile(join(dir, depo_anahtari))).rejects.toThrow();
      expect((await get("ali", `/attachments?kayit_turu=GOREV&kayit_id=${gorev}`)).json().ekler.map((e: { id: string }) => e.id)).not.toContain(ekId);
      const liste = (await get("ik", "/attachment-destructions", IK)).json().imhalar;
      expect(liste[0]).toMatchObject({ durum: "TAMAMLANDI", tutanak: { imha_hesabi: "test görevlisi", ek: { id: ekId, dosya_adi: "kisisel.png" }, depo: { silinen_surum: 1 } } });
      const { rows } = await pool.query(`SELECT islem FROM audit_log WHERE hedef = $1 ORDER BY id`, [`attachment:${ekId}`]);
      expect(rows.map((r) => r.islem)).toEqual(["EK_YUKLE", "EK_IMHA_ONAY", "EK_IMHA"]);
    });
  });
});
