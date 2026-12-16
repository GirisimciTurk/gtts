import { PROCESSING_AGREEMENT_VERSION } from "@gtts/api";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import { Companies, ENTRY_MESSAGES, HOME_COMPANY, accountId, splitAccountId } from "./companies.js";
import type { EkypSso } from "./ekyp-sso.js";
import { girisSiniri } from "./limits.js";
import { panelHandler } from "./panel.js";
import { Passwords } from "./passwords.js";

const OTHER = "11111111-2222-4333-8444-555555555555";
const FRESH = "66666666-7777-4888-9999-aaaaaaaaaaaa";
const membership = (sirket_id: string, sirket_adi: string, no = "P-0001", tur = "SIRKET", ek: { askida?: boolean; yonetici?: boolean } = {}) => ({
  sirket_id, sirket_adi, tur, crm_personel_id: no, ad_soyad: "Deniz Test", yonetici: false, askida: false, ...ek,
});

describe("account ids", () => {
  it("keeps plain personnel numbers for the first company and qualifies the others", () => {
    assert.equal(accountId(HOME_COMPANY, "CRM-1"), "CRM-1");
    assert.deepEqual(splitAccountId("CRM-1"), { sub: "CRM-1", sirket: HOME_COMPANY });
    assert.deepEqual(splitAccountId(accountId(OTHER, "P-0001")), { sub: "P-0001", sirket: OTHER });
    // Not a company id in front: an odd personnel number stays a personnel number.
    assert.deepEqual(splitAccountId("A:1"), { sub: "A:1", sirket: HOME_COMPANY });
  });
});

describe("companies in the panel gateway", () => {
  let server: http.Server;
  let api: http.Server;
  let base = "";
  let open = false;
  let source: "web" | "admin" = "web";
  const management = new Set<string>();
  let memberships: ReturnType<typeof membership>[] = [];
  let invites: { id: string; sirket_adi: string; davet_eden: string; bitis: string }[] = [];
  let calls: { url: string; body: unknown; token: string }[] = [];
  const issued: { sub: string; claims: { roller: string[]; sirket?: string } }[] = [];

  before(async () => {
    api = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const body = chunks.length ? (JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>) : null;
        calls.push({ url: req.url!, body, token: req.headers.authorization ?? "" });
        const send = (status: number, b: unknown) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(b));
        if (req.url === "/platform/memberships") return send(200, { uyelikler: memberships, davetler: invites });
        if (req.url === "/platform/companies") {
          if (body!.ad === "Dolu") return send(409, { hata: "En fazla 3 şirket kurabilirsin" });
          memberships.push(membership(FRESH, String(body!.ad ?? "Kişisel alanım"), "P-0001", String(body!.tur)));
          return send(201, memberships.at(-1));
        }
        if (req.url?.startsWith("/platform/invites/")) return send(200, { uyelik: body!.kabul ? membership(OTHER, "Davet AŞ", "P-0007") : null });
        if (req.url?.startsWith("/platform/teams")) return body?.degisiklik && (body.degisiklik as { ad?: string }).ad === "x" ? send(409, { hata: "Olmaz" }) : send(200, { ekipler: [], kisisel_alan: 2 });
        return send(200, { ok: true });
      });
    });
    await new Promise<void>((r) => api.listen(0, "127.0.0.1", r));
    const apiUrl = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
    const dir = mkdtempSync(path.join(tmpdir(), "gtts-panel-"));
    const companies = new Companies(apiUrl, async () => "service", (sub) => (sub === "CRM-1" ? ["IK"] : []), fetch, { get openSignUp() { return open; }, management });
    // The sign-in itself is covered by ekyp-sso.test.ts: here EKYP always answers with the same person.
    const client = {
      cfg: { webOrigin: "http://localhost:5173", adminOrigin: null },
      clearStateCookie: () => "gtts_sso=; Max-Age=0",
      finish: async () => ({ purpose: { kind: "panel", source }, email: "deniz@ornek.test", name: "Deniz Test" }),
    } as unknown as EkypSso;
    let handler: ReturnType<typeof panelHandler> | undefined;
    server = http.createServer((req, res) => void handler!(req, res, new URL(req.url!, base)));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    handler = panelHandler({
      issuer: base,
      apiUrl,
      staticDir: dir,
      findUser: async () => undefined,
      names: new Map([["CRM-1", "Deniz Test"], ["CRM-2", "Ayrı Kişi"]]),
      fileRoles: new Map(),
      checkPassword: async () => "yanlis",
      ortakSifreGecisi: false,
      passwords: new Passwords(dir),
      limit: girisSiniri(),
      issue: async (sub, claims) => (issued.push({ sub, claims }), "user-token"),
      sso: { client, page: {} as never, onDeviceSignIn: async () => {}, companies, get openSignUp() { return open; } },
    });
  });
  after(() => {
    server.close();
    api.close();
  });
  beforeEach(() => {
    open = false;
    source = "web";
    management.clear();
    memberships = [];
    invites = [];
    calls = [];
    issued.length = 0;
  });

  const cookies = (res: Response) => res.headers.getSetCookie().map((c) => c.split(";")[0]!).filter((c) => !c.endsWith("="));
  const signIn = async (cookie = "") => {
    const res = await fetch(`${base}/panel/sso/donus?code=x&state=y`, { redirect: "manual", headers: { cookie } });
    return { status: res.status, text: await res.text(), cookie: cookies(res).join("; ") };
  };
  const me = async (cookie: string) => (await fetch(`${base}/panel/ben`, { headers: { cookie } })).json() as Promise<Record<string, any>>;
  const post = (p: string, cookie: string, body: unknown, headers: Record<string, string> = { "x-gtts-panel": "1" }) =>
    fetch(`${base}/panel/${p}`, { method: "POST", headers: { "content-type": "application/json", cookie, ...headers }, body: JSON.stringify(body) });

  it("turns away an account without a company or invitation while sign-up is closed", async () => {
    const r = await signIn();
    assert.equal(r.status, 403);
    assert.ok(!r.cookie.includes("gtts_deneme"));
  });

  it("signs an employee of the first company in as before: plain number, file roles, no company claim", async () => {
    memberships = [membership(HOME_COMPANY, "Ana", "CRM-1")];
    const { cookie } = await signIn();
    const m = await me(cookie);
    assert.equal(m.crm_personel_id, "CRM-1");
    assert.deepEqual(m.roller, ["IK"]);
    assert.equal(m.kisiler["CRM-2"], "Ayrı Kişi");
    await fetch(`${base}/panel/api/manage/me`, { headers: { cookie } });
    assert.deepEqual(issued, [{ sub: "CRM-1", claims: { roller: ["IK"] } }]);
  });

  it("works in another company with its claim, without roles or names of the first company", async () => {
    memberships = [membership(OTHER, "Başka AŞ")];
    const { cookie } = await signIn();
    const m = await me(cookie);
    assert.deepEqual([m.sirket_id, m.roller, m.kisiler], [OTHER, [], {}]);
    await fetch(`${base}/panel/api/manage/me`, { headers: { cookie } });
    assert.deepEqual(issued, [{ sub: "P-0001", claims: { roller: [], sirket: OTHER } }]);
  });

  it("switches only to companies the person belongs to and opens the last one at the next sign-in", async () => {
    memberships = [membership(HOME_COMPANY, "Ana", "CRM-1"), membership(OTHER, "Başka AŞ")];
    const { cookie } = await signIn();
    assert.equal((await post("sirket/sec", cookie, { sirket_id: FRESH })).status, 404);
    const res = await post("sirket/sec", cookie, { sirket_id: OTHER });
    assert.equal(res.status, 200);
    assert.equal((await me(cookie)).sirket_id, OTHER);
    const again = await signIn(cookies(res).join("; "));
    assert.equal((await me(again.cookie)).sirket_id, OTHER);
    // A remembered company the person left does not matter.
    memberships = [membership(HOME_COMPANY, "Ana", "CRM-1")];
    assert.equal((await me((await signIn(cookies(res).join("; "))).cookie)).sirket_id, HOME_COMPANY);
  });

  it("first run: an invited person sees the invitation, has no API access, and gets in by accepting", async () => {
    invites = [{ id: FRESH, sirket_adi: "Davet AŞ", davet_eden: "Ece", bitis: "2026-12-29T00:00:00.000Z" }];
    const { status, cookie } = await signIn();
    assert.equal(status, 303);
    const m = await me(cookie);
    assert.deepEqual([m.kurulum, m.eposta, m.davetler.length, m.sirket_kurulabilir], [true, "deniz@ornek.test", 1, false]);
    assert.equal((await fetch(`${base}/panel/api/manage/me`, { headers: { cookie } })).status, 409);
    assert.equal(issued.length, 0);
    assert.equal((await post("sirket/kur", cookie, { tur: "SIRKET", ad: "Yeni" })).status, 403);
    assert.equal((await post("sirket/davet", cookie, { id: FRESH, kabul: true })).status, 200);
    assert.equal((await me(cookie)).crm_personel_id, "P-0007");
    // The gateway answers for the verified email, never for one in the request.
    const answer = calls.find((c) => c.url.endsWith("/answer"))!;
    assert.deepEqual(answer, { url: `/platform/invites/${FRESH}/answer`, body: { eposta: "deniz@ornek.test", ad_soyad: "Deniz Test", kabul: true }, token: "Bearer service" });
  });

  it("opens a personal account by itself on the first sign-in when sign-up is open, once", async () => {
    open = true;
    const first = await me((await signIn()).cookie);
    assert.deepEqual([first.kurulum, first.sirket_id, first.sirketler.length], [undefined, FRESH, 1]);
    assert.deepEqual(calls.find((c) => c.url === "/platform/companies")!.body, { eposta: "deniz@ornek.test", ad_soyad: "Deniz Test", tur: "KISISEL" });
    await signIn();
    assert.equal(calls.filter((c) => c.url === "/platform/companies").length, 1);
  });

  it("does not open a personal account over a waiting invitation, or from the admin panel", async () => {
    open = true;
    invites = [{ id: OTHER, sirket_adi: "Davet AŞ", davet_eden: "Ece", bitis: "2026-12-29T00:00:00.000Z" }];
    assert.equal((await me((await signIn()).cookie)).kurulum, true);
    invites = [];
    source = "admin";
    const r = await signIn();
    assert.equal(r.status, 403);
    assert.match(r.text, /yönettiği bir ekip ya da şirket yok/);
    assert.equal(calls.filter((c) => c.url === "/platform/companies").length, 0);
  });

  it("opens a management account only from the admin panel", async () => {
    open = true;
    management.add("CRM-1");
    memberships = [membership(HOME_COMPANY, "Ana", "CRM-1")];
    const r = await signIn();
    assert.equal(r.status, 403);
    assert.ok(!r.cookie.includes("gtts_deneme"));
    assert.equal(calls.filter((c) => c.url === "/platform/companies").length, 0);
    source = "admin";
    assert.equal((await me((await signIn()).cookie)).crm_personel_id, "CRM-1");
  });

  it("shows all teams only to a management account that came in from the admin panel", async () => {
    management.add("CRM-1");
    memberships = [membership(HOME_COMPANY, "Ana", "CRM-1"), membership(OTHER, "Başka AŞ")];
    const teams = (cookie: string, path = "", init: RequestInit = {}) => fetch(`${base}/panel/yonetim/ekipler${path}`, { ...init, headers: { cookie, ...init.headers } });
    assert.equal((await teams("")).status, 401);
    source = "admin";
    const { cookie } = await signIn();
    assert.equal((await me(cookie)).yonetim, true);
    assert.deepEqual(await (await teams(cookie)).json(), { ekipler: [], kisisel_alan: 2 });
    // The right belongs to the person, not to the open company, and the actor is taken from the session.
    assert.equal((await post("sirket/sec", cookie, { sirket_id: OTHER })).status, 200);
    const gonder = (ad: string, headers: Record<string, string> = { "x-gtts-panel": "1" }) =>
      teams(cookie, `/${OTHER}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ islem: "AD", ad, yapan: "P-9" }) });
    assert.equal((await gonder("Yeni")).status, 200);
    assert.deepEqual(calls.findLast((c) => c.url === `/platform/teams/${OTHER}`)!.body, { yapan: "CRM-1", degisiklik: { islem: "AD", ad: "Yeni", yapan: "P-9" } });
    assert.equal((await gonder("x")).status, 409);
    assert.equal((await gonder("Yeni", {})).status, 403);
    assert.equal((await teams(cookie, "/..%2Fcompanies")).status, 404);
    // No longer a management account: the open session loses it at once.
    management.clear();
    assert.equal((await teams(cookie)).status, 403);
  });

  it("gives nobody else the list of teams", async () => {
    memberships = [membership(OTHER, "Başka AŞ", "P-0001", "SIRKET", { yonetici: true })];
    for (source of ["web", "admin"] as const) {
      const { cookie } = await signIn();
      const m = await me(cookie);
      assert.equal(m.yonetim, false);
      assert.deepEqual(m.sirketler, [{ id: OTHER, ad: "Başka AŞ", tur: "SIRKET", yonetici: true, askida: false }]);
      assert.equal((await fetch(`${base}/panel/yonetim/ekipler`, { headers: { cookie } })).status, 403);
    }
  });

  it("does not open a suspended company; the person still has SyncHUB for themselves", async () => {
    memberships = [membership(OTHER, "Askıdaki", "P-0001", "SIRKET", { askida: true })];
    const kapali = await signIn();
    assert.equal(kapali.status, 403);
    open = true;
    const { cookie } = await signIn();
    const m = await me(cookie);
    assert.equal(m.sirket_id, FRESH);
    assert.ok(m.sirketler.some((s: { askida: boolean }) => s.askida));
    assert.equal((await post("sirket/sec", cookie, { sirket_id: OTHER })).status, 403);
    assert.equal((await me(cookie)).sirket_id, FRESH);
  });

  it("gives no account for connecting a computer to a management account", async () => {
    const c = (list: unknown[]) => new Companies("http://api", async () => "t", () => [], async () => Response.json({ uyelikler: list, davetler: [] }), { openSignUp: true, management: new Set(["CRM-1"]) });
    await assert.rejects(c([membership(HOME_COMPANY, "Ana", "CRM-1"), membership(OTHER, "Başka AŞ")]).enter("a@b.test", "A", "device"), { message: ENTRY_MESSAGES.managementOnly, status: 403 });
    // The same number in another company is another person.
    assert.equal((await c([membership(OTHER, "Başka AŞ", "CRM-1")]).enter("a@b.test", "A", "device")).accounts.length, 1);
  });

  it("creates a company when sign-up is open and shows the server's refusal", async () => {
    open = true;
    const { cookie } = await signIn();
    assert.equal((await post("sirket/kur", cookie, { tur: "SIRKET", ad: " x " })).status, 400);
    assert.equal((await post("sirket/kur", cookie, { tur: "BASKA" })).status, 400);
    const full = await post("sirket/kur", cookie, { tur: "SIRKET", ad: "Dolu", sozlesme: PROCESSING_AGREEMENT_VERSION });
    assert.equal(full.status, 409);
    assert.match(((await full.json()) as { hata: string }).hata, /En fazla 3/);
    // The data processing agreement must be accepted, in its current version.
    assert.equal((await post("sirket/kur", cookie, { tur: "SIRKET", ad: "Yeni AŞ" })).status, 400);
    assert.equal((await post("sirket/kur", cookie, { tur: "SIRKET", ad: "Yeni AŞ", sozlesme: "2020-01-01" })).status, 400);
    assert.equal((await post("sirket/kur", cookie, { tur: "SIRKET", ad: "Yeni AŞ", sozlesme: PROCESSING_AGREEMENT_VERSION })).status, 200);
    assert.equal((await me(cookie)).sirket_id, FRESH);
  });

  it("refuses company requests from other sites", async () => {
    memberships = [membership(OTHER, "Başka AŞ")];
    const { cookie } = await signIn();
    assert.equal((await post("sirket/sec", cookie, { sirket_id: OTHER }, {})).status, 403);
    assert.equal((await post("sirket/sec", "", { sirket_id: OTHER })).status, 401);
  });
});
