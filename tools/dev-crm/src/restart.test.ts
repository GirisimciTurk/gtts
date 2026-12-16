/**
 * The gateway right after a restart: the Time Service is not up yet, so the list of people is unknown. An agent
 * that refreshes its session in that moment must be told to come back, not that its owner has left.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";

const listen = (s: http.Server, port = 0) =>
  new Promise<number>((done) => s.listen(port, "127.0.0.1", () => done((s.address() as AddressInfo).port)));
const close = (s: http.Server) => new Promise((done) => s.close(done));

async function freePort() {
  const s = http.createServer();
  const port = await listen(s);
  await close(s);
  return port;
}

it("keeps an agent's session until the list of people is known, then refreshes it", { timeout: 60_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "gateway-restart-"));
  const [apiPort, port] = [await freePort(), await freePort()];
  await writeFile(join(dir, "org.json"), JSON.stringify({ ofisler: [], birimler: [], personel: [] }));
  await writeFile(join(dir, "ilk-aktarim-tamam"), "done");
  await writeFile(join(dir, "refresh-tokens.json"), JSON.stringify({ present: "P-1", gone: "P-2" }));
  const gateway = spawn(process.execPath, ["--import", "tsx", new URL("main.ts", import.meta.url).pathname], {
    stdio: "ignore",
    env: {
      ...process.env,
      DEV_DIR: dir,
      DEV_CRM_HOST: "127.0.0.1",
      DEV_CRM_PORT: String(port),
      DEV_CRM_ISSUER: `http://127.0.0.1:${port}`,
      DEV_CRM_PROXY: "0",
      DEV_CRM_DEV_TOKEN: "0",
      DEV_CRM_DATA_FILE: join(dir, "org.json"),
      DEV_CRM_API_URL: `http://127.0.0.1:${apiPort}/api/v1`,
    },
  });
  const api = http.createServer((_, res) => {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ kisiler: [{ crm_personel_id: "P-1", ad_soyad: "Present", eposta: "p@x.test", aktif: true }] }));
  });
  const refresh = async (token: string) => {
    const body = new URLSearchParams({ grant_type: "refresh_token", refresh_token: token, client_id: "gtts-ajan" });
    const res = await fetch(`http://127.0.0.1:${port}/oauth/token`, { method: "POST", body });
    return { status: res.status, body: (await res.json()) as { error?: string; access_token?: string } };
  };
  const until = async (ready: () => Promise<boolean>) => {
    while (!(await ready().catch(() => false))) await new Promise((r) => setTimeout(r, 200));
  };
  try {
    await until(async () => (await fetch(`http://127.0.0.1:${port}/jwks`)).ok);
    assert.deepEqual(await refresh("present"), { status: 503, body: { error: "temporarily_unavailable" } });

    await listen(api, apiPort);
    let answer = await refresh("present");
    await until(async () => {
      if (answer.status === 503) answer = await refresh("present");
      return answer.status !== 503;
    });
    assert.equal(answer.status, 200);
    assert.ok(answer.body.access_token);
    // Somebody who really left is still signed out.
    assert.deepEqual(await refresh("gone"), { status: 400, body: { error: "invalid_grant" } });
  } finally {
    gateway.kill();
    await close(api);
    await rm(dir, { recursive: true, force: true });
  }
});
