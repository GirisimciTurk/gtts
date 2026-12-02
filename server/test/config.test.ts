import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";

describe("yapılandırma", () => {
  it("boş değişken verilmemiş sayılır (compose `${X:-}`)", () => {
    const c = loadConfig({ DATABASE_URL: "postgres://u@h/db", CRM_JWKS_URL: "", CRM_ISSUER: "", SMTP_HOST: "", SMTP_FROM: "", SMTP_PORT: "" });
    expect(c.CRM_JWKS_URL).toBeUndefined();
    expect(c.SMTP_HOST).toBeUndefined();
    expect(c.SMTP_PORT).toBe(587);
  });

  it("SMTP_HOST verildiyse SMTP_FROM gerekir", () => {
    expect(() => loadConfig({ DATABASE_URL: "postgres://u@h/db", SMTP_HOST: "smtp.sirket.com" })).toThrow(/SMTP_FROM/);
    const c = loadConfig({ DATABASE_URL: "postgres://u@h/db", SMTP_HOST: "smtp.sirket.com", SMTP_FROM: "GTTS <gtts@sirket.com>", SMTP_TLS: "tls", SMTP_PORT: "465" });
    expect(c).toMatchObject({ SMTP_TLS: "tls", SMTP_PORT: 465 });
  });
});
