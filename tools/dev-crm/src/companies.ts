/**
 * Companies of a person who signed in with EKYP (15 Dec 2026): the Time Service knows which companies a verified
 * email belongs to and which invitations wait; the gateway asks it with the service token and puts the chosen
 * company into the tokens it issues (claim `sirket`).
 *
 * An account is one person in one company. Its id is what refresh tokens and device codes store: the plain personnel
 * number in the first company (as before companies existed), `<company>:<number>` in the others, because numbers are
 * only unique inside a company.
 */
import type { CompanyKind, MembershipsResponse, Membership, PendingInvite, TeamChange, TeamDetail, TeamsResponse } from "@gtts/api";

export const HOME_COMPANY = "00000000-0000-4000-8000-000000000001";

export interface Account {
  id: string;
  sub: string;
  /** Company id; HOME_COMPANY for the first one. */
  sirket: string;
  sirketAdi: string;
  tur: CompanyKind;
  adSoyad: string;
  /** Token roles, only known for the first company (organisation file). */
  roller: string[];
  /** Head or administrator of the company. */
  yonetici: boolean;
  /** Suspended by the EKYP management: listed, but cannot be opened. */
  askida: boolean;
}

export const accountId = (sirket: string, sub: string): string => (sirket === HOME_COMPANY ? sub : `${sirket}:${sub}`);

const FOREIGN = /^([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}):(.+)$/;

/** Account id → token subject and company claim. The first company's tokens carry no claim (older services). */
export function splitAccountId(id: string): { sub: string; sirket: string } {
  const m = FOREIGN.exec(id);
  return m ? { sub: m[2]!, sirket: m[1]! } : { sub: id, sirket: HOME_COMPANY };
}

export const companyClaim = (sirket: string): { sirket?: string } => (sirket === HOME_COMPANY ? {} : { sirket });

/** Where a person comes in: a management account only exists in the EKYP admin panel. */
export type Entry = "web" | "admin" | "device";

export const ENTRY_MESSAGES = {
  managementOnly: "Bu bir yönetim hesabı: SyncHUB'ı EKYP yönetim panelinden aç. Yönetim hesabına bilgisayar bağlanmaz.",
  notManager: "Bu EKYP hesabının SyncHUB'da yönettiği bir ekip ya da şirket yok. Kendi hesabın için SyncHUB'ı EKYP'den (Araçlar) aç.",
  suspended: "Ekibin EKYP yönetimi tarafından askıya alındı. Ekibinin yöneticisine ya da EKYP'ye yaz.",
} as const;

/** A refusal of the Time Service worth showing to the person. */
export class CompanyError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

export class Companies {
  constructor(
    private readonly apiUrl: string,
    private readonly serviceToken: () => Promise<string>,
    private readonly rolesOf: (sub: string) => string[],
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly policy: { openSignUp: boolean; management: ReadonlySet<string> } = { openSignUp: false, management: new Set() },
  ) {}

  private async call<T>(path: string, body?: unknown): Promise<T> {
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.apiUrl}/platform${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: { authorization: `Bearer ${await this.serviceToken()}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch {
      throw new CompanyError("Sunucuya ulaşılamadı, biraz sonra yeniden dene.", 502);
    }
    const answer = (await res.json().catch(() => null)) as (T & { hata?: unknown; ayrinti?: unknown }) | null;
    if (res.ok && answer) return answer;
    if (res.status >= 500 || res.status === 401) {
      console.error(`/platform${path} → ${res.status}`);
      throw new CompanyError("Sunucuya ulaşılamadı, biraz sonra yeniden dene.", 502);
    }
    throw new CompanyError(typeof answer?.hata === "string" ? answer.hata : "İstek yapılamadı", res.status);
  }

  private account(m: Membership): Account {
    return {
      id: accountId(m.sirket_id, m.crm_personel_id),
      sub: m.crm_personel_id,
      sirket: m.sirket_id,
      sirketAdi: m.sirket_adi,
      tur: m.tur,
      adSoyad: m.ad_soyad ?? m.crm_personel_id,
      roller: m.sirket_id === HOME_COMPANY ? this.rolesOf(m.crm_personel_id) : [],
      yonetici: m.yonetici,
      askida: m.askida,
    };
  }

  async of(email: string): Promise<{ accounts: Account[]; invites: PendingInvite[] }> {
    const r = await this.call<MembershipsResponse>("/memberships", { eposta: email });
    return { accounts: r.uyelikler.map((m) => this.account(m)), invites: r.davetler };
  }

  /**
   * The accounts a signed-in person comes in with. Everybody with an EKYP account has a SyncHUB account (16 Dec 2026):
   * without a company or an open invitation they get their personal space here, on first use, so EKYP accounts that
   * never touch SyncHUB leave no data in it. A management account opens only from the admin panel.
   */
  async enter(email: string, name: string, entry: Entry): Promise<{ accounts: Account[]; invites: PendingInvite[] }> {
    const r = await this.of(email);
    if (entry !== "admin" && r.accounts.some((a) => this.policy.management.has(a.id))) throw new CompanyError(ENTRY_MESSAGES.managementOnly, 403);
    const open = r.accounts.filter((a) => !a.askida);
    if (open.length || r.invites.length) return { ...r, accounts: open };
    if (!this.policy.openSignUp) {
      if (r.accounts.length) throw new CompanyError(ENTRY_MESSAGES.suspended, 403);
      return r;
    }
    if (entry === "admin") throw new CompanyError(ENTRY_MESSAGES.notManager, 403);
    try {
      return { accounts: [await this.create(email, name, "KISISEL")], invites: [] };
    } catch (err) {
      // Two tabs at once: the other one has created it.
      const again = err instanceof CompanyError && err.status === 409 ? await this.of(email) : null;
      const accounts = again?.accounts.filter((a) => !a.askida) ?? [];
      if (accounts.length) return { accounts, invites: again!.invites };
      throw err;
    }
  }

  async create(email: string, name: string, tur: CompanyKind, ad?: string, sozlesme?: string, unlimited = false): Promise<Account> {
    return this.account(await this.call<Membership>("/companies", { eposta: email, ad_soyad: name, tur, ...(tur === "SIRKET" ? { ad, sozlesme, ...(unlimited ? { sinirsiz: true } : {}) } : {}) }));
  }

  /** Personnel number of the management account behind this email; null for everybody else. Asked on every request. */
  async managementOf(email: string): Promise<string | null> {
    return (await this.of(email)).accounts.find((a) => this.policy.management.has(a.id))?.sub ?? null;
  }

  teams = () => this.call<TeamsResponse>("/teams");
  team = (id: string) => this.call<TeamDetail>(`/teams/${encodeURIComponent(id)}`);
  changeTeam = (id: string, yapan: string, degisiklik: TeamChange) => this.call<TeamDetail>(`/teams/${encodeURIComponent(id)}`, { yapan, degisiklik });

  async answer(email: string, name: string, inviteId: string, kabul: boolean): Promise<Account | null> {
    const { uyelik } = await this.call<{ uyelik: Membership | null }>(`/invites/${encodeURIComponent(inviteId)}/answer`, { eposta: email, ad_soyad: name, kabul });
    return uyelik && this.account(uyelik);
  }
}
