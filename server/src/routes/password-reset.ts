/**
 * Şifre sıfırlama yetkisi (CRM) · 2026-12-05. Şifreleri CRM tutar; bir yöneticinin ya da İK'nın başka
 * birine geçici şifre vermesine CRM, bu uç 200 dönerse izin verir. Ortak deneme şifresi kalktığından
 * şifre sıfırlama, hesap ele geçirmenin yolu olmasın diye kurallar:
 *
 * - Yapan, hedefin şu anki birimini kapsayan PERSONEL_DUZENLE'ye sahip (birimi yoksa şirket geneli).
 * - Hedef etkin bir çalışan; yapanın kendisi değil (kendi şifresini CRM'de kendisi değiştirir); genel müdür değil.
 * - Hedef yapanın yöneticisi değil (yönetici zinciri, vekalet dahil): kimse üstünün hesabını ele geçiremez.
 * - Hedefin yapanda olmayan bir yetkisi yok: hedefin her yetkisi (şablon ve kişiye verilenler, yöneticilik,
 *   CRM token rolleri) yapanın aynı yetkisinin kapsamında. Müdür yardımcısı İK'nın ya da sistem
 *   yöneticisinin şifresini sıfırlayıp onların yetkisini kullanamaz. Token rolleri Zaman Servisinde
 *   saklanmadığından CRM bildirir (`hedef_roller`); son bir saatte İK rolüyle görülen kişi (ik_rolu_goruldu)
 *   CRM bildirmese de İK sayılır.
 *
 * Başarılıysa denetim kaydına SIFRE_SIFIRLAMA yazılır (şifre yazılmaz; CRM onu Zaman Servisine hiç
 * göndermez) ve kişiye bildirim gider: kendisi istemediyse yöneticisine haber verir.
 */
import { sql } from "drizzle-orm";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { ErrorResponse, ManagedEmployeeParams, PasswordResetRequest, PasswordResetResponse, type Permission, type Preferences } from "@gtts/api";
import { queryRows, type Db } from "../db/client.js";
import { requireUser, USER_ROLES, type UserAuthOptions, type UserRole } from "../auth/user-token.js";
import { covers, loadPermissions, type Permissions } from "../auth/permissions.js";
import { HttpError } from "../http-error.js";
import { audit } from "../audit.js";
import { businessDayOf } from "../compute/tz.js";
import { loadPreferences } from "../preferences.js";

const errors = { 400: ErrorResponse, 401: ErrorResponse, 403: ErrorResponse, 404: ErrorResponse, 409: ErrorResponse, 503: ErrorResponse };

/** Hedefin yetkilerinden yapanın kapsamadıkları (yetki adları). */
export function uncoveredPermissions(yapan: Permissions, hedef: Permissions): Permission[] {
  const eksik: Permission[] = [];
  for (const [yetki, s] of hedef.yetkiler) {
    const kapsar = s.sirket ? covers(yapan, yetki, null) : [...s.birimler].every((b) => covers(yapan, yetki, b));
    if (!kapsar) eksik.push(yetki);
  }
  return eksik;
}

export const passwordResetRoutes = (db: Db, auth: UserAuthOptions | null): FastifyPluginAsyncZod =>
  async (app) => {
    app.addHook("preHandler", requireUser(db, auth));

    app.post(
      "/manage/employees/:id/password-reset",
      {
        schema: {
          tags: ["yönetim"],
          summary: "Şifre sıfırlama yetkisi: CRM geçici şifreyi yalnızca 200'de kaydeder",
          description:
            "Yapan hedefin birimini kapsayan PERSONEL_DUZENLE'ye sahip olmalı. Hedef etkin olmalı; yapanın kendisi, genel müdür ya da " +
            "yapanın yöneticisi olamaz; yapanda olmayan bir yetkisi (CRM token rolleri `hedef_roller` dahil) olamaz. Şifre gönderilmez. " +
            "Denetim kaydına SIFRE_SIFIRLAMA yazılır ve kişiye bildirim gider.",
          security: [{ crmKullanici: [] }],
          params: ManagedEmployeeParams,
          body: PasswordResetRequest,
          response: { 200: PasswordResetResponse, ...errors },
        },
      },
      async (req) => {
        const u = req.authUser!;
        const bugun = businessDayOf(new Date(), u.saatDilimi);
        const [t] = await queryRows<{
          id: string;
          crm_personel_id: string;
          ad_soyad: string | null;
          aktif: boolean;
          birim_id: string | null;
          genel_mudur: boolean;
          ik_goruldu: boolean;
          yonetir: boolean;
        }>(
          db,
          sql`SELECT e.id, e.crm_personel_id, e.ad_soyad, e.aktif, m.unit_id AS birim_id,
                     EXISTS (SELECT 1 FROM org_units g WHERE g.ust_birim_id IS NULL AND g.tur = 'SIRKET' AND g.yonetici_id = e.id) AS genel_mudur,
                     e.ik_rolu_goruldu IS NOT NULL AS ik_goruldu,
                     gtts_yonetir(e.id, ${u.employeeId}::uuid, ${bugun}::date) AS yonetir
              FROM employees e
              LEFT JOIN LATERAL (SELECT unit_id FROM unit_memberships WHERE employee_id = e.id AND bitis IS NULL
                                 ORDER BY baslangic DESC LIMIT 1) m ON true
              WHERE e.id = ${req.params.id}::uuid AND e.imha_zamani IS NULL`,
        );
        if (!t) throw new HttpError(404, "Çalışan bulunamadı");
        if (t.crm_personel_id !== req.body.crm_personel_id) throw new HttpError(409, "Personel numarası bu kişiyle uyuşmuyor");
        if (t.id === u.employeeId) throw new HttpError(403, "Kendi şifreni Hesabım'dan değiştirirsin");
        if (!t.aktif) throw new HttpError(409, "Ayrılmış personele şifre verilmez");
        if (t.genel_mudur) throw new HttpError(403, "Genel müdürün şifresi sıfırlanamaz");
        if (!covers(u.yetki, "PERSONEL_DUZENLE", t.birim_id)) throw new HttpError(403, "Bu kişi yetkinin kapsamında değil");
        if (t.yonetir) throw new HttpError(403, "Yöneticinin şifresini sıfırlayamazsın");

        const roller = new Set<UserRole>(req.body.hedef_roller.filter((r): r is UserRole => (USER_ROLES as readonly string[]).includes(r)));
        if (t.ik_goruldu) roller.add("IK");
        const eksik = uncoveredPermissions(u.yetki, await loadPermissions(db, t.id, roller));
        if (eksik.length > 0) {
          throw new HttpError(403, `Bu kişinin sende olmayan yetkisi var (${eksik.join(", ")}); şifresini bu yetkileri kapsayan biri sıfırlar`);
        }

        const [kim] = await queryRows<{ ad: string }>(db, sql`SELECT coalesce(ad_soyad, crm_personel_id) AS ad FROM employees WHERE id = ${u.employeeId}`);
        const dil: Preferences["dil"] = (await loadPreferences(db, [t.id])).get(t.id)?.dil ?? "tr";
        const ad = kim?.ad ?? "";
        const baslik = dil === "en" ? "Your password was reset" : "Şifren sıfırlandı";
        const govde =
          dil === "en"
            ? `${ad} gave you a temporary password. Set your own password under My account at first sign-in. If you did not ask for this, tell your manager.`
            : `${ad} sana geçici bir şifre verdi. İlk girişte Hesabım'dan kendi şifreni belirle. Bunu sen istemediysen yöneticine haber ver.`;
        const now = new Date();
        await db.transaction(async (tx) => {
          await audit(tx, u.employeeId, "SIFRE_SIFIRLAMA", `employee:${t.id}`, { crm_personel_id: t.crm_personel_id });
          // Bildirim türü: ayrı bir "hesap" türü göç ister; o gelene kadar uyarı niteliğindeki ISTISNA kullanılır.
          await tx.execute(sql`
            INSERT INTO notifications (alici_id, tur, anahtar, baslik, govde, baglanti)
            VALUES (${t.id}, 'ISTISNA', ${`sifre:${t.id}:${now.toISOString()}`}, ${baslik}, ${govde.slice(0, 1000)},
                    ${JSON.stringify({ ekran: "hesap" })}::jsonb)
            ON CONFLICT (alici_id, anahtar) DO NOTHING`);
        });
        return { employee_id: t.id, crm_personel_id: t.crm_personel_id, ad_soyad: t.ad_soyad };
      },
    );
  };
