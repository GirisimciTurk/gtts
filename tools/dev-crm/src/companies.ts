/**
 * Companies of a person who signed in with EKYP (15 Dec 2026): the Time Service knows which companies a verified
 * email belongs to and which invitations wait; the gateway asks it with the service token and puts the chosen
 * company into the tokens it issues (claim `sirket`).
 *
 * An account is one person in one company. Its id is what refresh tokens and device codes store: the plain personnel
 * number in the first company (as before companies existed), `<company>:<number>` in the others, because numbers are
 * only unique inside a company.
 */
import type { CompanyKind, MembershipsResponse, Membership, PendingInvite } from "@gtts/api";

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
}

export const accountId = (sirket: string, sub: string): string => (sirket === HOME_COMPANY ? sub : `${sirket}:${sub}`);

const FOREIGN = /^([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}):(.+)$/;

/** Account id → token subject and company claim. The first company's tokens carry no claim (older services). */
export function splitAccountId(id: string): { sub: string; sirket: string } {
  const m = FOREIGN.exec(id);
  return m ? { sub: m[2]!, sirket: m[1]! } : { sub: id, sirket: HOME_COMPANY };
}

export const companyClaim = (sirket: string): { sirket?: string } => (sirket === HOME_COMPANY ? {} : { sirket });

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
  ) {}

  private async call<T>(path: string, body: unknown): Promise<T> {
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.apiUrl}/platform${path}`, {
        method: "POST",
        headers: { authorization: `Bearer ${await this.serviceToken()}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    } catch {
      throw new CompanyError("Sunucuya ulaşılamadı, biraz sonra yeniden dene.", 502);
    }
    const answer = (await res.json().catch(() => null)) as (T & { hata?: unknown; ayrinti?: unknown }) | null;
    if (res.ok && answer) return answer;
    if (res.status >= 500 || res.status === 401) {
      console.error(`POST /platform${path} → ${res.status}`);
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
    };
  }

  async of(email: string): Promise<{ accounts: Account[]; invites: PendingInvite[] }> {
    const r = await this.call<MembershipsResponse>("/memberships", { eposta: email });
    return { accounts: r.uyelikler.map((m) => this.account(m)), invites: r.davetler };
  }

  async create(email: string, name: string, tur: CompanyKind, ad?: string): Promise<Account> {
    return this.account(await this.call<Membership>("/companies", { eposta: email, ad_soyad: name, tur, ...(tur === "SIRKET" ? { ad } : {}) }));
  }

  async answer(email: string, name: string, inviteId: string, kabul: boolean): Promise<Account | null> {
    const { uyelik } = await this.call<{ uyelik: Membership | null }>(`/invites/${encodeURIComponent(inviteId)}/answer`, { eposta: email, ad_soyad: name, kabul });
    return uyelik && this.account(uyelik);
  }
}
