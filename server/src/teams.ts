/**
 * All teams for the EKYP management account (16 Dec 2026 decision): who runs them, how many people and computers,
 * last sign of life; rename, suspend, choose administrators and the owner. Working hours are not here on purpose: the
 * team is the data controller, EKYP only processes for it. Every change is written to the team's own audit log (as
 * "EKYP yönetimi") and, with the person who made it, to the first company's.
 */
import { sql } from "drizzle-orm";
import type { Team, TeamChange, TeamDetail, TeamMember, TeamsResponse } from "@gtts/api";
import { audit, PLATFORM_ACTOR } from "./audit.js";
import { queryRows, type Db } from "./db/client.js";
import { HOME_COMPANY, runInCompany } from "./db/company.js";
import { HttpError } from "./http-error.js";

interface Row {
  id: string;
  ad: string;
  kurulus: Date;
  askiya_alinma: Date | null;
  aski_gerekce: string | null;
  sahip_id: string | null;
  sahip_ad: string | null;
  sahip_eposta: string | null;
  kisi: number;
  yonetici: number;
  cihaz: number;
  davet: number;
  son_baglanti: Date | null;
}

const toTeam = (r: Row): Team => ({
  id: r.id,
  ad: r.ad,
  kurulus: r.kurulus.toISOString(),
  askiya_alinma: r.askiya_alinma?.toISOString() ?? null,
  aski_gerekce: r.aski_gerekce,
  sahip: r.sahip_id ? { id: r.sahip_id, ad: r.sahip_ad, eposta: r.sahip_eposta } : null,
  ana: r.id === HOME_COMPANY,
  kisi: r.kisi,
  yonetici: r.yonetici,
  cihaz: r.cihaz,
  davet: r.davet,
  son_baglanti: r.son_baglanti?.toISOString() ?? null,
});

export async function listTeams(db: Db): Promise<TeamsResponse> {
  const [rows, [alan]] = await Promise.all([
    queryRows<Row>(db, sql`SELECT * FROM gtts_ekipler()`),
    queryRows<{ n: number }>(db, sql`SELECT gtts_kisisel_alan_sayisi() AS n`),
  ]);
  return { ekipler: rows.map(toTeam), kisisel_alan: alan?.n ?? 0 };
}

export async function teamDetail(db: Db, id: string): Promise<TeamDetail> {
  const [row] = await queryRows<Row>(db, sql`SELECT * FROM gtts_ekipler() WHERE id = ${id}::uuid`);
  if (!row) throw new HttpError(404, "Ekip bulunamadı");
  const uyeler = await runInCompany(row.id, () =>
    queryRows<Omit<TeamMember, "rol" | "son_baglanti"> & { yonetici: boolean; son: Date | null }>(db, sql`
      SELECT e.id, e.ad_soyad AS ad, e.eposta, u.ad AS birim, e.sirket_yoneticisi AS yonetici, e.calisma_turu <> 'PAZARLAMACI' AS atanabilir,
             (SELECT count(*)::int FROM devices d WHERE d.employee_id = e.id AND d.aktif AND d.silinme_zamani IS NULL) AS cihaz,
             (SELECT max(d.son_baglanti) FROM devices d WHERE d.employee_id = e.id AND d.silinme_zamani IS NULL) AS son
      FROM employees e
      LEFT JOIN LATERAL (SELECT unit_id FROM unit_memberships WHERE employee_id = e.id AND bitis IS NULL ORDER BY baslangic DESC LIMIT 1) m ON true
      LEFT JOIN org_units u ON u.id = m.unit_id
      WHERE e.aktif ORDER BY lower(coalesce(e.ad_soyad, e.crm_personel_id))`),
  );
  return {
    ekip: toTeam(row),
    uyeler: uyeler.map(({ yonetici, son, ...u }) => ({
      ...u,
      rol: u.id === row.sahip_id ? ("SAHIP" as const) : yonetici ? ("YONETICI" as const) : ("UYE" as const),
      son_baglanti: son?.toISOString() ?? null,
    })),
  };
}

interface Executor {
  execute: Db["execute"];
}

/** Makes a person administrator of the current company, or an ordinary member again. */
export async function setCompanyAdmin(tx: Executor, employeeId: string, yonetici: boolean, yapan: string): Promise<void> {
  const { rows } = await tx.execute<{ tur: string; sahip: boolean; onceki: boolean }>(sql`
    SELECT e.calisma_turu AS tur, e.sirket_yoneticisi AS onceki,
           EXISTS (SELECT 1 FROM org_units u WHERE u.ust_birim_id IS NULL AND u.tur = 'SIRKET' AND u.yonetici_id = e.id) AS sahip
    FROM employees e WHERE e.id = ${employeeId} AND e.aktif FOR UPDATE OF e`);
  const kisi = rows[0];
  if (!kisi) throw new HttpError(404, "Aktif çalışan bulunamadı");
  if (kisi.sahip) throw new HttpError(409, "Ekibin sahibi zaten her yetkiye sahip");
  if (yonetici && kisi.tur === "PAZARLAMACI") throw new HttpError(409, "Pazarlamacı yönetici yapılamaz");
  if (kisi.onceki === yonetici) return;
  await tx.execute(sql`UPDATE employees SET sirket_yoneticisi = ${yonetici} WHERE id = ${employeeId}`);
  await audit(tx, yapan, yonetici ? "SIRKET_YONETICISI_YAP" : "SIRKET_YONETICISI_KALDIR", `employee:${employeeId}`, {});
}

export async function changeTeam(db: Db, id: string, b: TeamChange, yapan: string): Promise<TeamDetail> {
  const { ekip } = await teamDetail(db, id);
  if (ekip.ana && (b.islem === "ASKI" || b.islem === "SAHIP")) throw new HttpError(409, "İlk şirket askıya alınamaz ve devredilemez");
  await runInCompany(ekip.id, () =>
    db.transaction(async (tx) => {
      const kaydet = (islem: string, hedef: string, ayrinti: object) => audit(tx, PLATFORM_ACTOR, islem, hedef, ayrinti);
      if (b.islem === "AD") {
        // The trigger keeps the company's name the same (0064).
        await tx.execute(sql`UPDATE org_units SET ad = ${b.ad} WHERE ust_birim_id IS NULL AND tur = 'SIRKET'`);
        await kaydet("SIRKET_ADI", `company:${ekip.id}`, { yeni: b.ad, onceki: ekip.ad });
      } else if (b.islem === "ASKI") {
        if ((ekip.askiya_alinma !== null) === b.askida) return;
        await tx.execute(sql`
          UPDATE companies SET askiya_alinma = ${b.askida ? sql`now()` : null}, aski_gerekce = ${b.askida ? b.gerekce || null : null} WHERE id = ${ekip.id}`);
        await kaydet(b.askida ? "SIRKET_ASKIYA_AL" : "SIRKET_ASKIDAN_CIKAR", `company:${ekip.id}`, b.askida ? { gerekce: b.gerekce || null } : {});
      } else if (b.islem === "YONETICI") {
        await setCompanyAdmin(tx, b.employee_id, b.yonetici, PLATFORM_ACTOR);
      } else {
        if (b.employee_id === ekip.sahip?.id) return;
        const { rowCount } = await tx.execute(sql`
          UPDATE employees SET sirket_yoneticisi = false WHERE id = ${b.employee_id} AND aktif AND calisma_turu = 'TAM_ZAMANLI'`);
        if (!rowCount) throw new HttpError(409, "Ekibin sahibi, etkin ve tam zamanlı bir üye olmalı");
        // The previous owner stays an administrator; removing them is a separate step.
        if (ekip.sahip) await tx.execute(sql`UPDATE employees SET sirket_yoneticisi = true WHERE id = ${ekip.sahip.id} AND aktif`);
        await tx.execute(sql`UPDATE org_units SET yonetici_id = ${b.employee_id} WHERE ust_birim_id IS NULL AND tur = 'SIRKET'`);
        await kaydet("SIRKET_DEVRET", `employee:${b.employee_id}`, { onceki: ekip.sahip?.id ?? null });
      }
    }),
  );
  await runInCompany(HOME_COMPANY, async () => {
    const [kisi] = await queryRows<{ id: string }>(db, sql`SELECT id FROM employees WHERE crm_personel_id = ${yapan}`);
    await audit(db, kisi?.id ?? PLATFORM_ACTOR, "EKIP_YONETIMI", `company:${ekip.id}`, { ekip: ekip.ad, ...b });
  });
  return teamDetail(db, ekip.id);
}
