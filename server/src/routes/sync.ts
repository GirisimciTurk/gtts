/**
 * POST /api/v1/sync/employees — CRM'deki personel ve organizasyon değişikliklerinin aktarımı.
 * Şartname v2 → CRM'e eklenecekler (Organizasyon ekranı, personel kartı alanları, değişiklik webhook'u).
 *
 * Sıra: birimler (önce ad ve tür, sonra üst birimler) → personel ve ekip üyelikleri → birim yöneticileri.
 * Böylece aynı gönderimde birbirine başvuran kayıtlar sıradan bağımsız yazılır. Her kayıt kendi
 * savepoint'inde yazılır; hatalı kayıt yalnızca kendisini düşürür ve `hatalar` listesinde döner.
 */
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { ErrorResponse, SyncRequest, SyncResponse, type SyncResponse as SyncResult } from "@gtts/api";
import type { Db } from "../db/client.js";
import { requireService } from "../auth/service-token.js";
import type { UserAuthOptions } from "../auth/user-token.js";
import { localParts } from "../compute/tz.js";

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

class SyncError extends Error {}

function validTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

function localDate(tz: string, now = new Date()): string {
  const p = localParts(now, tz);
  return `${p.year}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`;
}

async function one<T>(tx: Tx, query: ReturnType<typeof sql>): Promise<T | undefined> {
  return (await tx.execute(query)).rows[0] as T | undefined;
}

export const syncRoutes = (db: Db, auth: UserAuthOptions | null): FastifyPluginAsyncZod =>
  async (app) => {
    app.post(
      "/sync/employees",
      {
        preHandler: requireService(auth),
        bodyLimit: 10 * 1024 * 1024,
        schema: {
          tags: ["senkronizasyon"],
          summary: "CRM'den personel kartları, birimler ve ekip üyelikleri (servis hesabı)",
          security: [{ crmServis: [] }],
          body: SyncRequest,
          response: { 200: SyncResponse, 401: ErrorResponse, 503: ErrorResponse },
        },
      },
      async (req) => {
        const { birimler, personel } = req.body;
        const result: SyncResult = {
          birimler: { eklenen: 0, guncellenen: 0 },
          personel: { eklenen: 0, guncellenen: 0 },
          hatalar: [],
        };
        const failed = new Set<string>();

        // Her kayıt kendi savepoint'inde: hata olursa yalnızca o kaydın değişiklikleri geri alınır.
        const each = async <T>(tx: Tx, items: readonly T[], key: (x: T) => string, fn: (sp: Tx, x: T) => Promise<void>) => {
          for (const item of items) {
            const k = key(item);
            if (failed.has(k)) continue;
            try {
              await tx.transaction((sp) => fn(sp, item));
            } catch (err) {
              failed.add(k);
              const msg = err instanceof SyncError ? err.message : `yazılamadı: ${(err as Error).message}`;
              result.hatalar.push({ kayit: k, hata: msg });
            }
          }
        };
        const unitKey = (u: { crm_birim_id: string }) => `birim:${u.crm_birim_id}`;
        const empKey = (e: { crm_personel_id: string }) => `personel:${e.crm_personel_id}`;

        await db.transaction(async (tx) => {
          // 1) Birimler: ad ve tür.
          await each(tx, birimler, unitKey, async (sp, u) => {
            const r = await one<{ eklendi: boolean }>(sp, sql`
              INSERT INTO org_units (id, crm_birim_id, ad, tur) VALUES (${randomUUID()}, ${u.crm_birim_id}, ${u.ad}, ${u.tur})
              ON CONFLICT (crm_birim_id) DO UPDATE SET ad = EXCLUDED.ad, tur = EXCLUDED.tur
              RETURNING (xmax = 0) AS eklendi`);
            result.birimler[r?.eklendi ? "eklenen" : "guncellenen"]++;
          });

          // 2) Üst birimler: döngü oluşturan bağlantı reddedilir.
          await each(tx, birimler, unitKey, async (sp, u) => {
            if (u.ust_birim_id === null) {
              await sp.execute(sql`UPDATE org_units SET ust_birim_id = NULL WHERE crm_birim_id = ${u.crm_birim_id}`);
              return;
            }
            const parent = await one<{ id: string }>(sp, sql`SELECT id FROM org_units WHERE crm_birim_id = ${u.ust_birim_id}`);
            if (!parent) throw new SyncError(`üst birim bulunamadı: ${u.ust_birim_id}`);
            const cycle = await one<{ var: boolean }>(sp, sql`
              WITH RECURSIVE zincir AS (
                SELECT id, ust_birim_id FROM org_units WHERE id = ${parent.id}
                UNION SELECT o.id, o.ust_birim_id FROM org_units o JOIN zincir z ON o.id = z.ust_birim_id
              )
              SELECT EXISTS (SELECT 1 FROM zincir z JOIN org_units u ON u.id = z.id WHERE u.crm_birim_id = ${u.crm_birim_id}) AS var`);
            if (cycle?.var) throw new SyncError("birim kendi alt biriminin altına bağlanamaz");
            await sp.execute(sql`UPDATE org_units SET ust_birim_id = ${parent.id} WHERE crm_birim_id = ${u.crm_birim_id}`);
          });

          // 3) Personel kartları ve ekip üyelikleri.
          await each(tx, personel, empKey, async (sp, e) => {
            if (!validTimeZone(e.saat_dilimi)) throw new SyncError(`geçersiz saat dilimi: ${e.saat_dilimi}`);
            if ((e.mesai_baslangic === null) !== (e.mesai_bitis === null)) {
              throw new SyncError("mesai başlangıcı ve bitişi birlikte verilmeli");
            }
            let officeId: number | null = null;
            if (e.ofis_kodu !== null) {
              const o = await one<{ id: number }>(sp, sql`SELECT id FROM offices WHERE kod = ${e.ofis_kodu}`);
              if (!o) throw new SyncError(`ofis kodu bulunamadı: ${e.ofis_kodu}`);
              officeId = o.id;
            }
            const gunler = [...new Set(e.calisma_gunleri)].sort();
            const row = await one<{ id: string; eklendi: boolean }>(sp, sql`
              INSERT INTO employees (id, crm_personel_id, ad_soyad, eposta, office_id, ulke, saat_dilimi,
                mesai_baslangic, mesai_bitis, calisma_gunleri, ise_giris, dogum_tarihi, ayrilis, aktif)
              VALUES (${randomUUID()}, ${e.crm_personel_id}, ${e.ad_soyad}, ${e.eposta.toLowerCase()}, ${officeId},
                ${e.ulke}, ${e.saat_dilimi}, ${e.mesai_baslangic}::time, ${e.mesai_bitis}::time,
                ${sql.param(gunler)}::smallint[], ${e.ise_giris}::date, ${e.dogum_tarihi}::date, ${e.ayrilis}::date, ${e.aktif})
              ON CONFLICT (crm_personel_id) DO UPDATE SET
                ad_soyad = EXCLUDED.ad_soyad, eposta = EXCLUDED.eposta, office_id = EXCLUDED.office_id,
                ulke = EXCLUDED.ulke, saat_dilimi = EXCLUDED.saat_dilimi, mesai_baslangic = EXCLUDED.mesai_baslangic,
                mesai_bitis = EXCLUDED.mesai_bitis, calisma_gunleri = EXCLUDED.calisma_gunleri,
                ise_giris = EXCLUDED.ise_giris, dogum_tarihi = EXCLUDED.dogum_tarihi, ayrilis = EXCLUDED.ayrilis,
                aktif = EXCLUDED.aktif
              RETURNING id, (xmax = 0) AS eklendi`);
            const employeeId = row!.id;

            const open = await one<{ unit_id: string; baslangic: string }>(sp, sql`
              SELECT unit_id, baslangic::text FROM unit_memberships WHERE employee_id = ${employeeId} AND bitis IS NULL`);
            if (e.ekip === null) {
              // Hiçbir ekipte değil: açık üyelik bugün (çalışanın yerel tarihi) kapanır.
              if (open) {
                const bugun = localDate(e.saat_dilimi);
                await sp.execute(sql`
                  UPDATE unit_memberships SET bitis = greatest(${bugun}::date, baslangic + 1)
                  WHERE employee_id = ${employeeId} AND bitis IS NULL`);
              }
            } else {
              const unit = await one<{ id: string; tur: string }>(sp, sql`SELECT id, tur FROM org_units WHERE crm_birim_id = ${e.ekip.crm_birim_id}`);
              if (!unit) throw new SyncError(`ekip bulunamadı: ${e.ekip.crm_birim_id}`);
              if (unit.tur === "SIRKET") throw new SyncError("çalışan doğrudan şirkete bağlanamaz; bir ekip ya da departman seçilmeli");
              if (open?.unit_id !== unit.id) {
                if (open) {
                  if (e.ekip.baslangic <= open.baslangic) {
                    throw new SyncError(`yeni ekip başlangıcı (${e.ekip.baslangic}) önceki ekip başlangıcından (${open.baslangic}) sonra olmalı`);
                  }
                  await sp.execute(sql`
                    UPDATE unit_memberships SET bitis = ${e.ekip.baslangic}::date
                    WHERE employee_id = ${employeeId} AND bitis IS NULL`);
                }
                // Geçmiş bir üyelikle çakışırsa EXCLUDE kısıtı reddeder (tek ekip kuralı).
                await sp.execute(sql`
                  INSERT INTO unit_memberships (employee_id, unit_id, baslangic)
                  VALUES (${employeeId}, ${unit.id}, ${e.ekip.baslangic}::date)`);
              }
            }
            result.personel[row!.eklendi ? "eklenen" : "guncellenen"]++;
          });

          // 4) Birim yöneticileri (personel artık yazıldı).
          await each(tx, birimler, unitKey, async (sp, u) => {
            let managerId: string | null = null;
            if (u.yonetici_crm_personel_id !== null) {
              const m = await one<{ id: string }>(sp, sql`SELECT id FROM employees WHERE crm_personel_id = ${u.yonetici_crm_personel_id}`);
              if (!m) throw new SyncError(`yönetici bulunamadı: ${u.yonetici_crm_personel_id}`);
              managerId = m.id;
            }
            await sp.execute(sql`UPDATE org_units SET yonetici_id = ${managerId} WHERE crm_birim_id = ${u.crm_birim_id}`);
          });
        });

        req.log.info(
          { birimler: result.birimler, personel: result.personel, hata: result.hatalar.length },
          "CRM senkronizasyonu",
        );
        return result;
      },
    );
  };
