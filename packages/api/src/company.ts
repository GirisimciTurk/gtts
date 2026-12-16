import { z } from "zod";
import { PROCESSING_AGREEMENT_VERSION } from "./legal.js";

/**
 * Companies (15 Dec 2026): SyncHUB opens to every EKYP account. A person signs in with EKYP, then creates a company,
 * accepts an invitation or uses SyncHUB alone. The sign-in gateway calls the /platform endpoints with the service
 * token after EKYP has verified the email; EKYP's own server calls /hooks/ekyp/account with the signed hook.
 */

/** SIRKET: a team. KISISEL: one person alone; nobody else can join. */
export const CompanyKind = z.enum(["SIRKET", "KISISEL"]);
export type CompanyKind = z.infer<typeof CompanyKind>;

const Email = z.email().max(254);

export const PlatformPerson = z.object({ eposta: Email });

export const Membership = z.object({
  sirket_id: z.uuid(),
  sirket_adi: z.string(),
  tur: CompanyKind,
  crm_personel_id: z.string(),
  ad_soyad: z.string().nullable(),
  /** Head or administrator of the company. */
  yonetici: z.boolean(),
  /** Suspended by the EKYP management: cannot be opened. */
  askida: z.boolean(),
});
export type Membership = z.infer<typeof Membership>;

export const PendingInvite = z.object({
  id: z.uuid(),
  sirket_adi: z.string(),
  davet_eden: z.string(),
  bitis: z.iso.datetime(),
});
export type PendingInvite = z.infer<typeof PendingInvite>;

/** POST /platform/memberships: where a verified email belongs and where it is invited. */
export const MembershipsResponse = z.object({ uyelikler: z.array(Membership), davetler: z.array(PendingInvite) });
export type MembershipsResponse = z.infer<typeof MembershipsResponse>;

export const CompanyCreate = z
  .object({
    eposta: Email,
    ad_soyad: z.string().trim().min(1).max(200),
    tur: CompanyKind,
    /** Company name; not used for KISISEL. */
    ad: z.string().trim().min(2, "Ekip ya da şirket adı en az 2 karakter olmalı").max(120).optional(),
    /** Set by the gateway for the EKYP management account: no limit on the number of teams. */
    sinirsiz: z.boolean().optional(),
    /** Version of the data processing agreement the founder accepted; not used for KISISEL. */
    sozlesme: z.string().max(20).optional(),
  })
  .refine((b) => b.tur === "KISISEL" || b.ad !== undefined, { message: "Ekip ya da şirket adı gerekli", path: ["ad"] })
  .refine((b) => b.tur === "KISISEL" || b.sozlesme === PROCESSING_AGREEMENT_VERSION, { message: "Veri işleme sözleşmesini kabul etmelisin; sayfayı yenileyip yeniden dene", path: ["sozlesme"] });
export type CompanyCreate = z.infer<typeof CompanyCreate>;

export const InviteParams = z.object({ id: z.uuid() });
export const InviteAnswer = z.object({ eposta: Email, ad_soyad: z.string().trim().min(1).max(200), kabul: z.boolean() });
/** The new membership; null when the invitation was declined. */
export const InviteAnswerResponse = z.object({ uyelik: Membership.nullable() });

// ---- All teams, for the EKYP management account (through the gateway only) ----

export const Team = z.object({
  id: z.uuid(),
  ad: z.string(),
  kurulus: z.iso.datetime(),
  askiya_alinma: z.iso.datetime().nullable(),
  aski_gerekce: z.string().nullable(),
  sahip: z.object({ id: z.uuid(), ad: z.string().nullable(), eposta: z.string().nullable() }).nullable(),
  /** The first company runs the server: it cannot be suspended or handed over. */
  ana: z.boolean(),
  kisi: z.number().int(),
  yonetici: z.number().int(),
  cihaz: z.number().int(),
  davet: z.number().int(),
  son_baglanti: z.iso.datetime().nullable(),
});
export type Team = z.infer<typeof Team>;
/** POST /platform/teams: sizes only, no working hours. Personal spaces are a number. */
export const TeamsResponse = z.object({ ekipler: z.array(Team), kisisel_alan: z.number().int() });
export type TeamsResponse = z.infer<typeof TeamsResponse>;

export const TeamParams = z.object({ id: z.uuid() });
export const TeamMember = z.object({
  id: z.uuid(),
  ad: z.string().nullable(),
  eposta: z.string().nullable(),
  birim: z.string().nullable(),
  rol: z.enum(["SAHIP", "YONETICI", "UYE"]),
  /** May be made administrator or owner (marketers are outsiders). */
  atanabilir: z.boolean(),
  cihaz: z.number().int(),
  son_baglanti: z.iso.datetime().nullable(),
});
export type TeamMember = z.infer<typeof TeamMember>;
export const TeamDetail = z.object({ ekip: Team, uyeler: z.array(TeamMember) });
export type TeamDetail = z.infer<typeof TeamDetail>;

/** One change at a time. */
export const TeamChange = z.discriminatedUnion("islem", [
  z.object({ islem: z.literal("AD"), ad: z.string().trim().min(2).max(120) }),
  z.object({ islem: z.literal("ASKI"), askida: z.boolean(), gerekce: z.string().trim().max(300).optional() }),
  z.object({ islem: z.literal("YONETICI"), employee_id: z.uuid(), yonetici: z.boolean() }),
  z.object({ islem: z.literal("SAHIP"), employee_id: z.uuid() }),
]);
export type TeamChange = z.infer<typeof TeamChange>;
/** `yapan`: personnel number of the management account, for the audit log. */
export const TeamChangeRequest = z.object({ yapan: z.string().min(1).max(100), degisiklik: TeamChange });

// ---- Invitations, manager side ----

export const InviteCreate = z.object({ eposta: Email, birim_id: z.uuid() });
export const CompanyInvite = z.object({
  id: z.uuid(),
  eposta: z.string(),
  birim: z.object({ id: z.uuid(), ad: z.string() }),
  davet_eden: z.string().nullable(),
  zaman: z.iso.datetime(),
  bitis: z.iso.datetime(),
});
export type CompanyInvite = z.infer<typeof CompanyInvite>;
export const CompanyInvitesResponse = z.object({ davetler: z.array(CompanyInvite) });

// ---- Status card in EKYP (signed hook) ----

export const EkypAccountRequest = z.object({
  eposta: Email,
  /** Disconnect this computer before answering; only the person's own computers. */
  cihaz_ayir: z.uuid().optional(),
  /** Pause or resume tracking in one of the person's companies before answering. */
  takip: z.object({ sirket_id: z.uuid(), acik: z.boolean() }).optional(),
});
export const EkypAccountResponse = z.object({
  uyelikler: z.array(
    z.object({
      sirket_id: z.uuid(),
      sirket_adi: z.string(),
      tur: CompanyKind,
      /** Computers are collecting now; false outside working hours and while paused. */
      takip_acik: z.boolean(),
      /** Today so far; null for people without working hours tracking (freelancers, marketers). */
      bugun: z.object({ net_calisma_sn: z.number().int(), gelis: z.iso.datetime().nullable(), devam_ediyor: z.boolean() }).nullable(),
      cihazlar: z.array(
        z.object({
          id: z.uuid(),
          ad: z.string().nullable(),
          platform: z.enum(["windows", "macos", "linux"]),
          durum: z.enum(["AKTIF", "DEVRE_DISI"]),
          son_baglanti: z.iso.datetime().nullable(),
        }),
      ),
    }),
  ),
  davetler: z.array(PendingInvite),
  /** What can be downloaded from the package repository now (paths on this server). */
  indirme: z.object({
    windows: z.object({ surum: z.string(), yol: z.string() }).nullable(),
    /** Signed apt and pacman repository under /depo. */
    linux: z.boolean(),
  }),
});
export type EkypAccountResponse = z.infer<typeof EkypAccountResponse>;
