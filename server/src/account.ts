/**
 * Kişinin kendi hesabı (GET /me/account, GET /agent/account): kim olarak kayıtlı olduğu, ofisi ve
 * birimleri, kayıtlı cihazları ve ajanın son bildirdiği ağ. Yalnızca isteyen kişinin kendi satırları okunur.
 */
import { sql } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import type { AccountResponse } from "@gtts/api";
import { queryRows, type Db } from "./db/client.js";
import { currentNetwork } from "./agent/current-network.js";
import { matchesOfficeNetwork } from "./agent/ingest-logic.js";

/** Ajanın ağ bildirimi bundan eskiyse gösterilmez (ajan en geç 5 dakikada bir gönderir). */
const NETWORK_MAX_AGE_MS = 15 * 60 * 1000;

/**
 * İsteğin geldiği IP. Sunucu Caddy'nin arkasında çalışır; Caddy X-Forwarded-For'a istemcinin adresini
 * yazar (son girdi). Fastify'ın trustProxy ayarı açılmaz: günlüklere istemci IP'si yazılmasın diye
 * yalnızca burada, kişinin kendisine göstermek için okunur.
 */
export function requestIp(req: FastifyRequest): string | null {
  const xff = req.headers["x-forwarded-for"];
  const son = (Array.isArray(xff) ? xff.at(-1) : xff)?.split(",").at(-1)?.trim();
  const ip = son || req.socket.remoteAddress || null;
  return ip?.replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/, "") ?? null;
}

export async function accountOf(
  db: Db,
  employeeId: string,
  istek: { buCihaz: string | null; ip: string | null; webPanel?: string | null },
  now = new Date(),
): Promise<AccountResponse> {
  const [kisi] = await queryRows<{
    crm_personel_id: string;
    ad_soyad: string | null;
    eposta: string | null;
    ofis_kodu: string | null;
    ofis_adi: string | null;
    ofis_maclari: string[] | null;
  }>(
    db,
    sql`SELECT e.crm_personel_id, e.ad_soyad, e.eposta, o.kod AS ofis_kodu, o.ad AS ofis_adi,
               o.ag_gecidi_maclari::text[] AS ofis_maclari
        FROM employees e LEFT JOIN offices o ON o.id = e.office_id
        WHERE e.id = ${employeeId}`,
  );
  if (!kisi) throw new Error("çalışan bulunamadı");
  const [birimler, cihazlar] = await Promise.all([
    queryRows<{ ad: string }>(
      db,
      sql`SELECT u.ad FROM unit_memberships m
          JOIN org_units u ON u.id = m.unit_id
          JOIN employees e ON e.id = m.employee_id
          WHERE m.employee_id = ${employeeId}
            AND m.baslangic <= (${now.toISOString()}::timestamptz AT TIME ZONE e.saat_dilimi)::date
            AND (m.bitis IS NULL OR m.bitis > (${now.toISOString()}::timestamptz AT TIME ZONE e.saat_dilimi)::date)
          ORDER BY u.ad`,
    ),
    queryRows<{
      id: string;
      cihaz_adi: string | null;
      platform: "windows" | "macos" | "linux";
      sahiplik: "SIRKET" | "KISISEL";
      aktif: boolean;
      silindi: boolean;
      kayit_zamani: Date;
      son_baglanti: Date | null;
    }>(
      db,
      sql`SELECT id, cihaz_adi, platform, sahiplik, aktif, silinme_zamani IS NOT NULL AS silindi, kayit_zamani, son_baglanti
          FROM devices WHERE employee_id = ${employeeId}
          ORDER BY silinme_zamani IS NOT NULL, son_baglanti DESC NULLS LAST, kayit_zamani DESC`,
    ),
  ]);
  const ag = currentNetwork(employeeId, new Date(now.getTime() - NETWORK_MAX_AGE_MS));
  return {
    employee_id: employeeId,
    crm_personel_id: kisi.crm_personel_id,
    ad_soyad: kisi.ad_soyad,
    eposta: kisi.eposta,
    ofis: kisi.ofis_adi ? { kod: kisi.ofis_kodu, ad: kisi.ofis_adi } : null,
    birimler,
    cihazlar: cihazlar.map((c) => ({
      id: c.id,
      cihaz_adi: c.cihaz_adi,
      platform: c.platform,
      sahiplik: c.sahiplik,
      durum: c.silindi ? "SILINDI" : c.aktif ? "AKTIF" : "DEVRE_DISI",
      kayit_zamani: c.kayit_zamani.toISOString(),
      son_baglanti: c.son_baglanti?.toISOString() ?? null,
    })),
    ag: ag ? { ag_gecidi_mac: ag.mac, ofis_agi: matchesOfficeNetwork(ag.mac, kisi.ofis_maclari), zaman: ag.zaman.toISOString() } : null,
    baglanti_ip: istek.ip,
    bu_cihaz: istek.buCihaz,
    web_panel: istek.webPanel ?? null,
  };
}
