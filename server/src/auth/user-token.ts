/**
 * CRM → Zaman Servisi kullanıcı kimliği. Şartname v2 → Güvenlik → Kimlik doğrulama.
 *
 * CRM ekranları her istekte oturumdaki kullanıcının CRM tarafından imzalanmış kısa ömürlü
 * JWT'sini `Authorization: Bearer` başlığıyla gönderir. Zaman Servisi imzayı CRM'in JWKS
 * adresinden doğrular. Sözleşme:
 *
 *   iss    CRM_ISSUER ile aynı
 *   aud    CRM_AUDIENCE (varsayılan "gtts-zaman-servisi")
 *   sub    çalışanın CRM personel numarası (employees.crm_personel_id)
 *   iat    zorunlu; token en fazla 15 dakikalık olabilir
 *   exp    zorunlu
 *   roller isteğe bağlı dizi: "IK", "MUHASEBE", "SISTEM_YONETICISI"
 *   sirket isteğe bağlı: kişinin bu oturumdaki şirketi (companies.id); yoksa ilk şirket (HOME_COMPANY). Personel
 *          numarası yalnızca şirketinde tekildir: ikisi birlikte okunur.
 *
 * Ajanın OAuth2 cihaz akışıyla aldığı erişim token'ı aynı anahtarlarla imzalanır; farkı
 * `azp` = "gtts-ajan" taşıması ve 1 saate kadar geçerli olabilmesidir (bkz. agent-auth.ts).
 *
 * Yöneticilik ve ofis müdürlüğü token'dan değil, hiyerarşiden (org_units.yonetici_id,
 * offices.mudur_id) okunur. Doğrulanmamış başlıklara (X-Acting-User vb.) güvenilmez.
 */
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from "jose";
import { sql } from "drizzle-orm";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { Db } from "../db/client.js";
import { HOME_COMPANY, setCompany } from "../db/company.js";
import { loadPermissions, ROLE_PERMISSION, type Permissions } from "./permissions.js";

export const USER_ROLES = ["IK", "MUHASEBE", "SISTEM_YONETICISI"] as const;
export type UserRole = (typeof USER_ROLES)[number];
export const MAX_TOKEN_AGE = "15m";

export class TokenError extends Error {}

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export interface VerifiedToken {
  sub: string;
  /** Company of this session (claim `sirket`). */
  sirket: string;
  roller: UserRole[];
  /** Token'ı alan OAuth2 istemcisi (ajan: gtts-ajan, CRM servis hesabı: CRM_SYNC_CLIENT_ID). */
  azp: string | null;
}

/** CRM servis hesabının istemci kimliği varsayılanı (client credentials). */
export const DEFAULT_SYNC_CLIENT_ID = "crm-sync";

/** CRM imzalı bir JWT'yi doğrular; geçersizse TokenError fırlatır. */
export async function verifyCrmToken(
  opts: UserAuthOptions,
  token: string,
  check: { maxAge: string; azp?: string } = { maxAge: MAX_TOKEN_AGE },
): Promise<VerifiedToken> {
  try {
    const { payload } = await jwtVerify(token, opts.getKey, {
      issuer: opts.issuer,
      audience: opts.audience,
      requiredClaims: ["sub", "iat", "exp"],
      maxTokenAge: check.maxAge,
      clockTolerance: 30,
    });
    if (check.azp !== undefined && payload.azp !== check.azp) throw new TokenError("azp uyuşmuyor");
    const raw = Array.isArray(payload.roller) ? payload.roller : [];
    const sirket = payload.sirket ?? HOME_COMPANY;
    if (typeof sirket !== "string" || !UUID.test(sirket)) throw new TokenError("sirket geçersiz");
    return {
      sub: payload.sub!,
      sirket: sirket.toLowerCase(),
      // Token roles describe people of the first company's CRM. In every other company rights come only from
      // SyncHUB itself (the founder heads the company, others are granted by them).
      roller: sirket.toLowerCase() === HOME_COMPANY ? raw.filter((r): r is UserRole => (USER_ROLES as readonly unknown[]).includes(r)) : [],
      azp: typeof payload.azp === "string" ? payload.azp : null,
    };
  } catch (err) {
    throw err instanceof TokenError ? err : new TokenError("Geçersiz ya da süresi dolmuş token", { cause: err });
  }
}

export function bearer(header: string | undefined): string | null {
  return header?.startsWith("Bearer ") ? header.slice(7).trim() || null : null;
}

export interface UserAuthOptions {
  getKey: JWTVerifyGetKey;
  issuer: string;
  audience: string;
  /** CRM servis hesabının istemci kimliği; varsayılan "crm-sync". */
  syncClientId?: string;
}

export interface AuthUser {
  employeeId: string;
  crmPersonelId: string;
  saatDilimi: string;
  /** Token rolleri ve SyncHUB'da şirket genelinde verilmiş karşılıkları (IK, MUHASEBE, SISTEM_YONETIMI). */
  roller: ReadonlySet<UserRole>;
  /** Etkin yetkiler (src/auth/permissions.ts). */
  yetki: Permissions;
  /** Dış pazarlamacı (çalışma türü PAZARLAMACI): yalnızca kendi alanına girer, şirket içi yetkisi yoktur. */
  pazarlamaci: boolean;
}

/**
 * Pazarlamacının girebildiği rotalar (2026-12-09 kararı, migrations/0056_pazarlama.sql): kendi alanı (/marketing/...),
 * Hakedişim, Hesabım, verilerini indirme, erişim kaydı, bildirimler ve sorun bildirme. Diğer bütün CRM rotaları
 * şirket içidir; pazarlamacıya 403 döner. Yönetim rotaları (/marketing/offerings vb.) PAZARLAMA yetkisi ister ve
 * pazarlamacının yetkisi her zaman boştur.
 */
const PAZARLAMACI_ROTALARI: ReadonlySet<string> = new Set(
  ["/manage/me", "/me/account", "/me/export", "/me/access-log", "/me/payouts", "/me/errors", "/me/feedback", "/notifications", "/notifications/read"]
    .map((r) => `/api/v1${r}`),
);
export const PAZARLAMACI_GIREMEZ = "Pazarlamacı hesabı yalnızca kendi satış alanına, hakedişine ve hesabına girer";

export const COMPANY_SUSPENDED = "Bu ekip EKYP yönetimi tarafından askıya alındı";

export function pazarlamaciGirebilir(url: string | undefined): boolean {
  return url !== undefined && (PAZARLAMACI_ROTALARI.has(url) || url.startsWith("/api/v1/marketing/"));
}

declare module "fastify" {
  interface FastifyRequest {
    authUser?: AuthUser;
    /** authUser masaüstü uygulamasının cihaz kimliğinden kuruldu (auth/device-user.ts). */
    cihazKullanicisi?: boolean;
  }
}

export function remoteJwks(url: string): JWTVerifyGetKey {
  return createRemoteJWKSet(new URL(url), { cooldownDuration: 30_000, cacheMaxAge: 10 * 60_000 });
}

/**
 * CRM rotaları için preHandler: token'ı doğrular ve `req.authUser`'ı doldurur. `izsiz` rotalar (Soru Sor) kişiye
 * zaman damgası yazmaz: İK rolünün görülme anı anonim sorunun zamanıyla eşleşip soranı ele verirdi.
 */
export function requireUser(db: Db, opts: UserAuthOptions | null, secenek: { izsiz?: boolean } = {}) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    // Masaüstünden açılan web rotası (/agent/web/...): kişiyi cihaz sertifikası ve ajan token'ı belirledi (auth/device-user.ts).
    if (req.cihazKullanicisi && req.authUser) return;
    if (!opts) {
      return reply.code(503).send({ hata: "Kullanıcı kimlik doğrulaması yapılandırılmadı (CRM_JWKS_URL)" });
    }
    const token = bearer(req.headers.authorization);
    if (!token) return reply.code(401).send({ hata: "Bearer token gerekli" });

    let sub: string;
    let roller: UserRole[];
    try {
      let azp: string | null;
      let sirket: string;
      ({ sub, roller, azp, sirket } = await verifyCrmToken(opts, token));
      // Servis hesabı token'ı kişi verisi okuyamaz (şartname: yalnızca kullanıcı bağlamı olmayan çağrılar).
      if (azp === (opts.syncClientId ?? DEFAULT_SYNC_CLIENT_ID)) throw new TokenError("servis hesabı");
      setCompany(sirket);
    } catch {
      return reply.code(401).send({ hata: "Geçersiz ya da süresi dolmuş token" });
    }

    const res = await db.execute(
      sql`SELECT e.id, e.saat_dilimi, e.calisma_turu = 'PAZARLAMACI' AS pazarlamaci, c.askiya_alinma IS NOT NULL AS askida
          FROM employees e JOIN companies c ON c.id = e.sirket_id WHERE e.crm_personel_id = ${sub} AND e.aktif`,
    );
    const row = res.rows[0] as { id: string; saat_dilimi: string; pazarlamaci: boolean; askida: boolean } | undefined;
    if (!row) return reply.code(403).send({ hata: "Kullanıcı aktif bir çalışan değil" });
    if (row.askida) return reply.code(403).send({ hata: COMPANY_SUSPENDED });
    if (row.pazarlamaci) {
      if (!pazarlamaciGirebilir(req.routeOptions?.url)) return reply.code(403).send({ hata: PAZARLAMACI_GIREMEZ });
      // Şirket içi yetki ve roller (token rolleri dahil) pazarlamacıda etkisizdir.
      req.authUser = {
        employeeId: row.id, crmPersonelId: sub, saatDilimi: row.saat_dilimi, roller: new Set(),
        yetki: { genelMudur: false, yetkiler: new Map() }, pazarlamaci: true,
      };
      return;
    }

    req.authUser = await companyUser(db, { id: row.id, crmPersonelId: sub, saatDilimi: row.saat_dilimi }, roller, !secenek.izsiz);
  };
}

/**
 * Şirket içi kullanıcı (pazarlamacı değil): etkin yetkiler ve roller. Web (CRM token'ı) ve masaüstü (ajan token'ı,
 * auth/device-user.ts) aynı hesabı kullanır. `iz`: İK rolünün görülme anı yazılır (Soru Sor'da yazılmaz).
 */
export async function companyUser(
  db: Db,
  kisi: { id: string; crmPersonelId: string; saatDilimi: string },
  roller: Iterable<UserRole>,
  iz: boolean,
): Promise<AuthUser> {
  // SyncHUB'da verilen şirket geneli IK/MUHASEBE/SISTEM_YONETIMI yetkisi token rolüyle aynı etkiyi taşır.
  const yetki = await loadPermissions(db, kisi.id, roller);
  const etkinRoller = new Set<UserRole>(
    USER_ROLES.filter((r) => yetki.yetkiler.get(ROLE_PERMISSION[r])?.sirket),
  );

  // İK rolünün son görülmesi (İK bildirimlerinin alıcıları); yalnızca değişince ya da saatte bir yazılır.
  const ik = etkinRoller.has("IK");
  if (iz) await db.execute(sql`
    UPDATE employees SET ik_rolu_goruldu = CASE WHEN ${ik} THEN now() END
    WHERE id = ${kisi.id} AND CASE WHEN ${ik} THEN ik_rolu_goruldu IS NULL OR ik_rolu_goruldu < now() - interval '1 hour'
                                  ELSE ik_rolu_goruldu IS NOT NULL END`);
  return { employeeId: kisi.id, crmPersonelId: kisi.crmPersonelId, saatDilimi: kisi.saatDilimi, roller: etkinRoller, yetki, pazarlamaci: false };
}
