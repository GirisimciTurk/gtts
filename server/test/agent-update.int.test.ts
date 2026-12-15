/**
 * Ajan sürümü ve Windows otomatik güncellemesi: cihazın bildirdiği sürüm kaydedilir, /agent/config
 * paket deposundaki sürümü Windows cihazına duyurur. TEST_DATABASE_URL yoksa atlanır.
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AdminDevicesResponse, AgentConfigResponse } from "@gtts/api";
import type { z } from "zod";
import { buildApp } from "../src/app.js";
import { CompanyPool, createDb } from "../src/db/client.js";
import { migrate } from "../src/db/migrate.js";
import { UpdateManifest, agentVersionFromUserAgent } from "../src/agent/update-manifest.js";
import { createTestAuth, registerDevice, type RegisteredDevice, type TestAuth } from "./helpers/auth.js";

const url = process.env.TEST_DATABASE_URL;
const SHA = "a".repeat(64);

it("User-Agent'tan ajan sürümü", () => {
  expect(agentVersionFromUserAgent("gtts-agent/0.1.523")).toBe("0.1.523");
  expect(agentVersionFromUserAgent("gtts-agent/0.1.0 (windows)")).toBe("0.1.0");
  expect(agentVersionFromUserAgent("curl/8.0")).toBeNull();
  expect(agentVersionFromUserAgent("gtts-agent/1.2")).toBeNull();
  expect(agentVersionFromUserAgent(undefined)).toBeNull();
});

describe.skipIf(!url)("ajan sürümü ve güncelleme", () => {
  let pool: pg.Pool;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let auth: TestAuth;
  let dir: string;
  let win: RegisteredDevice;
  let lin: RegisteredDevice;

  const manifest = (icerik: unknown) => writeFile(join(dir, "windows", "surum.json"), JSON.stringify(icerik));
  const config = async (d: RegisteredDevice, ua = "gtts-agent/0.1.40") => {
    const res = await app.inject({ method: "GET", url: "/api/v1/agent/config", headers: { ...d.headers, "user-agent": ua } });
    expect(res.statusCode).toBe(200);
    return res.json() as AgentConfigResponse;
  };

  beforeAll(async () => {
    const c = new pg.Client({ connectionString: url });
    await c.connect();
    await c.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await c.end();
    await migrate(url!, () => {});
    pool = new CompanyPool({ connectionString: url });
    await pool.query(
      `INSERT INTO employees (id, crm_personel_id, ad_soyad, mesai_baslangic, mesai_bitis) VALUES
         ($1, 'P-1', 'Ayşe', '09:00', '18:00'), ($2, 'CRM-ADMIN', 'Yönetici', NULL, NULL)`,
      [randomUUID(), randomUUID()],
    );
    dir = await mkdtemp(join(tmpdir(), "gtts-depo-"));
    await mkdir(join(dir, "windows"));
    auth = await createTestAuth();
    app = await buildApp(createDb(pool), { logger: false }, {
      userAuth: auth.userAuth,
      agentAuth: auth.agentAuth,
      agentUpdates: new UpdateManifest(dir),
    });
    win = await registerDevice(app, auth, "P-1", { platform: "windows", cihaz_adi: "masa" });
    lin = await registerDevice(app, auth, "P-1", { platform: "linux", cihaz_adi: "dizustu" });
  });

  afterAll(async () => {
    await app?.close();
    await pool?.end();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it("sürüm dosyası yokken güncelleme duyurulmaz; varsa yalnızca Windows cihazına duyurulur", async () => {
    expect((await config(win)).guncelleme).toBeNull();
    await manifest({ surum: "0.1.42", dosya: "gtts-agent.msi", sha256: SHA });
    expect((await config(win)).guncelleme).toEqual({ surum: "0.1.42", yol: "/depo/windows/gtts-agent.msi", sha256: SHA });
    expect((await config(lin)).guncelleme).toBeNull();
  });

  it("bozuk sürüm dosyası duyurulmaz", async () => {
    await manifest({ surum: "0.1.42", dosya: "../../etc/passwd", sha256: SHA });
    expect(await new UpdateManifest(dir).windows()).toBeNull();
    await manifest({ surum: "son", dosya: "gtts-agent.msi", sha256: SHA });
    expect(await new UpdateManifest(dir).windows()).toBeNull();
    await manifest({ surum: "0.1.42", dosya: "gtts-agent.msi", sha256: SHA });
  });

  it("reports the Linux repository only once its public key is published", async () => {
    expect(await new UpdateManifest(dir).linux()).toBe(false);
    await writeFile(join(dir, "gtts.asc"), "key");
    expect(await new UpdateManifest(dir).linux()).toBe(true);
  });

  it("cihazın bildirdiği ajan sürümü kaydedilir ve Cihazlar sayfasında görünür", async () => {
    await config(win, "gtts-agent/0.1.40");
    await config(lin, "gtts-agent/0.1.41");
    let { rows } = await pool.query<{ cihaz_adi: string; ajan_surumu: string | null }>(`SELECT cihaz_adi, ajan_surumu FROM devices ORDER BY cihaz_adi`);
    expect(rows).toEqual([
      { cihaz_adi: "dizustu", ajan_surumu: "0.1.41" },
      { cihaz_adi: "masa", ajan_surumu: "0.1.40" },
    ]);
    // Güncellemeden sonra yeni sürüm hemen yazılır (son bağlantının dakikalık sınırını beklemez).
    await config(win, "gtts-agent/0.1.42");
    ({ rows } = await pool.query(`SELECT cihaz_adi, ajan_surumu FROM devices WHERE cihaz_adi = 'masa'`));
    expect(rows[0]!.ajan_surumu).toBe("0.1.42");
    // Tanınmayan User-Agent sürümü silmez.
    await config(win, "curl/8.0");
    ({ rows } = await pool.query(`SELECT cihaz_adi, ajan_surumu FROM devices WHERE cihaz_adi = 'masa'`));
    expect(rows[0]!.ajan_surumu).toBe("0.1.42");

    const res = await app.inject({
      method: "GET",
      url: "/api/v1/admin/devices",
      headers: { authorization: `Bearer ${await auth.userToken("CRM-ADMIN", { roller: ["SISTEM_YONETICISI"] })}` },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as z.infer<typeof AdminDevicesResponse>;
    expect(body.son_windows_surumu).toBe("0.1.42");
    expect(body.cihazlar.map((c) => [c.cihaz_adi, c.ajan_surumu])).toEqual(
      expect.arrayContaining([
        ["masa", "0.1.42"],
        ["dizustu", "0.1.41"],
      ]),
    );
  });
});
