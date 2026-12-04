/**
 * Gerçek ClamAV (clamd) ile tarama. TEST_CLAMAV_HOST tanımlı değilse atlanır:
 *   docker run -d --rm -p 127.0.0.1:53310:3310 clamav/clamav:1.5-debian13-slim
 *   TEST_CLAMAV_HOST=127.0.0.1 TEST_CLAMAV_PORT=53310 pnpm test
 */
import { describe, expect, it } from "vitest";
import { ClamdScanner } from "../src/attachments/scanner.js";

const host = process.env.TEST_CLAMAV_HOST;
const port = Number(process.env.TEST_CLAMAV_PORT ?? 3310);

/** EICAR deneme dosyası; depoda düz durmasın diye parçalardan kurulur (masaüstü tarayıcılar dosyayı silmesin). */
const eicar = () => Buffer.from(["X5O!P%@AP[4\\PZX54(P^)7CC)7}$", "EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*"].join(""), "ascii");

describe.skipIf(!host)("ClamAV taraması (gerçek clamd)", () => {
  const scanner = new ClamdScanner(host!, port, 60_000);

  it("PING'e PONG döner; kapalı adreste hata verir", async () => {
    await expect(scanner.ping()).resolves.toBeUndefined();
    await expect(new ClamdScanner("127.0.0.1", 1, 1_000).ping()).rejects.toThrow();
  });

  it("temiz dosya geçer", async () => {
    expect(await scanner.scan(Buffer.from("%PDF-1.7\nkanıt\n"))).toEqual({ temiz: true });
  });

  it("EICAR zararlı bulunur ve imza adı döner", async () => {
    const r = await scanner.scan(eicar());
    expect(r.temiz).toBe(false);
    expect(r.temiz === false && r.imza).toMatch(/eicar/i);
  });

  it("25 MB'lık (sınırdaki) dosya taranır", async () => {
    const big = Buffer.alloc(25 * 1024 * 1024, 0x41);
    expect(await scanner.scan(big)).toEqual({ temiz: true });
  });
});
