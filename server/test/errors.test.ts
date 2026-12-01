import { describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import type { Db } from "../src/db/client.js";

describe("hata biçimi", () => {
  it("doğrulama hataları ortak { hata, ayrinti } biçiminde döner", async () => {
    const app = await buildApp({} as Db, { logger: false });
    const res = await app.inject({ method: "POST", url: "/api/v1/agent/events", payload: { device_id: "x" } });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ hata: "Geçersiz istek", ayrinti: expect.any(Array) });
    const missing = await app.inject({ method: "GET", url: "/api/v1/yok" });
    expect(missing.statusCode).toBe(404);
    await app.close();
  });
});
