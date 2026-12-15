/**
 * Onaylı imha emirlerini uygular (yalnızca imha hesabıyla: gtts_imha rolü + kilidi aşabilen depo anahtarı).
 * Her emir için: dosyanın bütün sürümleri silinir, ek IMHA olur, imha tutanağı emre yazılır ve denetim
 * kaydına geçer. Tutanakta dosyanın içeriği değil, kimliği ve özeti bulunur.
 */
import { sql } from "drizzle-orm";
import { queryRows, type Db } from "../db/client.js";
import { runInCompany } from "../db/company.js";
import type { DestroyingStore } from "./store.js";

export interface DestructionResult {
  emir: string;
  ek: string;
  silinen_surum: number;
  hata?: string;
}

export async function executeDestructions(db: Db, store: DestroyingStore, operator: string, now = new Date()): Promise<DestructionResult[]> {
  const orders = await queryRows<{
    id: string; sirket_id: string; attachment_id: string; talep_eden: string; talep_eden_ad: string | null; gerekce: string; onay_zamani: Date;
    depo_anahtari: string; sha256: string; dosya_adi: string; mime: string; boyut_bayt: string; kayit_turu: string; kayit_id: string;
    employee_id: string; yukleyen: string; yukleme_zamani: Date; ozel_nitelikli: boolean;
  }>(
    db,
    sql`SELECT d.id, d.sirket_id, d.attachment_id, d.talep_eden, t.ad_soyad AS talep_eden_ad, d.gerekce, d.onay_zamani,
               a.depo_anahtari, a.sha256, a.dosya_adi, a.mime, a.boyut_bayt, a.kayit_turu, a.kayit_id, a.employee_id, a.yukleyen,
               a.yukleme_zamani, a.ozel_nitelikli
        FROM attachment_destructions d
        JOIN attachments a ON a.id = d.attachment_id
        LEFT JOIN employees t ON t.id = d.talep_eden
        WHERE d.durum = 'ONAYLANDI'
        ORDER BY d.onay_zamani`,
  );
  const out: DestructionResult[] = [];
  for (const o of orders) {
    let silinen = 0;
    try {
      silinen = await store.destroy(o.depo_anahtari);
    } catch (err) {
      const code = (err as { code?: string; name?: string }).code ?? (err as { name?: string }).name;
      // Nesne zaten yoksa imha tamamlanmış sayılır; başka hatada emir bekler.
      if (code !== "ENOENT" && code !== "NoSuchKey") {
        out.push({ emir: o.id, ek: o.attachment_id, silinen_surum: 0, hata: String((err as Error).message ?? err) });
        continue;
      }
    }
    const tutanak = {
      tutanak_no: o.id,
      imha_zamani: now.toISOString(),
      imha_hesabi: operator,
      onay: { onaylayan: o.talep_eden, onaylayan_ad: o.talep_eden_ad, onay_zamani: o.onay_zamani.toISOString(), gerekce: o.gerekce },
      ek: {
        id: o.attachment_id,
        dosya_adi: o.dosya_adi,
        mime: o.mime,
        boyut_bayt: Number(o.boyut_bayt),
        sha256: o.sha256,
        kayit_turu: o.kayit_turu,
        kayit_id: o.kayit_id,
        calisan: o.employee_id,
        yukleyen: o.yukleyen,
        yukleme_zamani: o.yukleme_zamani.toISOString(),
        ozel_nitelikli: o.ozel_nitelikli,
      },
      depo: { anahtar: o.depo_anahtari, silinen_surum: silinen },
    };
    // The record of the destruction belongs to the company of the file.
    await runInCompany(o.sirket_id, () => db.transaction(async (tx) => {
      await tx.execute(sql`UPDATE attachments SET durum = 'IMHA' WHERE id = ${o.attachment_id}`);
      await tx.execute(sql`
        UPDATE attachment_destructions SET durum = 'TAMAMLANDI', imha_zamani = ${now.toISOString()}, tutanak = ${JSON.stringify(tutanak)}::jsonb
        WHERE id = ${o.id} AND durum = 'ONAYLANDI'`);
      await tx.execute(sql`
        INSERT INTO audit_log (yapan, islem, hedef, ayrinti)
        VALUES (${o.talep_eden}, 'EK_IMHA', ${`attachment:${o.attachment_id}`}, ${JSON.stringify({ tutanak_no: o.id, imha_hesabi: operator, sha256: o.sha256 })}::jsonb)`);
    }));
    out.push({ emir: o.id, ek: o.attachment_id, silinen_surum: silinen });
  }
  return out;
}
