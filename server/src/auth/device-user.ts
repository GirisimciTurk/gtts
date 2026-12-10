/**
 * Masaüstünden web rotaları (9 Aralık 2026 kararı: webdeki gerekli özellikler masaüstüne gelir). Onay kuyruğu,
 * ekip durumu, takdir ve Başarı Puanı gibi web rotaları /agent/web altında ikinci kez açılır; kişiyi CRM token'ı
 * yerine cihaz sertifikası ve ajan token'ı (auth/agent-auth.ts) belirler. Yetki ve roller webdekiyle aynı
 * hesaplanır (ajan token'ı da CRM'in imzaladığı, rolleri taşıyan bir token'dır), rotaların kuralları değişmez.
 * Masaüstü pencereleri bu rotalara yalnızca ajan servisinin izin verdiği yollardan ulaşır (gtts-agent-core ipc.rs).
 */
import { sql } from "drizzle-orm";
import type { FastifyReply, FastifyRequest } from "fastify";
import { queryRows, type Db } from "../db/client.js";
import { requireDevice, type AgentAuthOptions } from "./agent-auth.js";
import { companyUser } from "./user-token.js";

export function requireDeviceUser(db: Db, opts: AgentAuthOptions | null) {
  const device = requireDevice(db, opts);
  return async (req: FastifyRequest, reply: FastifyReply) => {
    await device(req, reply);
    if (reply.sent) return;
    const d = req.authDevice!;
    const [kisi] = await queryRows<{ crm: string; saat_dilimi: string; tur: string }>(
      db,
      sql`SELECT crm_personel_id AS crm, saat_dilimi, calisma_turu AS tur FROM employees WHERE id = ${d.employeeId} AND aktif`,
    );
    // Serbest uzman ve pazarlamacı ajan kaydedemez; eski bir kayıt kalmışsa web rotalarına girmez.
    if (!kisi || kisi.tur === "SERBEST" || kisi.tur === "PAZARLAMACI") {
      return reply.code(403).send({ hata: "Bu hesap masaüstü uygulamasını kullanmaz" });
    }
    req.authUser = await companyUser(db, { id: d.employeeId, crmPersonelId: kisi.crm, saatDilimi: kisi.saat_dilimi }, d.roller ?? [], true);
    req.cihazKullanicisi = true;
  };
}
