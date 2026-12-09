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
    const c = loadConfig({ DATABASE_URL: "postgres://u@h/db", SMTP_HOST: "smtp.sirket.com", SMTP_FROM: "SyncHUB <gtts@sirket.com>", SMTP_TLS: "tls", SMTP_PORT: "465" });
    expect(c).toMatchObject({ SMTP_TLS: "tls", SMTP_PORT: 465 });
  });

  it("alarm adresleri virgülle ayrılır ve doğrulanır; depo kotası varsayılan 200 GB", () => {
    const base = { DATABASE_URL: "postgres://u@h/db" };
    expect(loadConfig({ ...base, ALARM_EMAIL: "" })).toMatchObject({ ALARM_EMAIL: [], ATTACHMENT_QUOTA_GB: 200 });
    expect(loadConfig({ ...base, ALARM_EMAIL: " bt@sirket.com, ops@sirket.com ,", ATTACHMENT_QUOTA_GB: "500" })).toMatchObject({
      ALARM_EMAIL: ["bt@sirket.com", "ops@sirket.com"],
      ATTACHMENT_QUOTA_GB: 500,
    });
    expect(() => loadConfig({ ...base, ALARM_EMAIL: "bt-sirket" })).toThrow(/ALARM_EMAIL/);
  });
});
