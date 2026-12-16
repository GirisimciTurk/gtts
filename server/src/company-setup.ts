/**
 * Creating a company and joining one (15 Dec 2026 decision). A person becomes an employee somewhere only by their own
 * act: they create the company, or accept an invitation sent to their verified EKYP email. Everything here runs in the
 * scope of the company it writes to (db/company.ts).
 */
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import type { CompanyCreate, EkypAccountResponse, Membership, MembershipsResponse } from "@gtts/api";
import { audit } from "./audit.js";
import { loadEmployee } from "./compute/recompute.js";
import { businessDayOf } from "./compute/tz.js";
import { queryRows, type Db } from "./db/client.js";
import { runInCompany } from "./db/company.js";
import { HttpError } from "./http-error.js";
import { nextNumber } from "./numbers.js";
import { currentDay } from "./routes/me.js";
import { setTracking, trackingOn } from "./tracking.js";

/** One person may found this many companies (and one personal space). */
const MAX_COMPANIES = 3;
export const INVITE_DAYS = 14;
/** Answered or expired invitations are deleted after this many days; accepted ones stay with the person's record. */
const INVITE_KEEP_DAYS = 30;
const TIME_ZONE = "Europe/Istanbul";

/** What migrations 0017, 0033 and 0056 gave the first company. */
const LEAVE_TYPES: [ad: string, birim: string, bakiyeden: boolean, ozel: boolean][] = [
  ["Yıllık ücretli izin", "GUN", true, false],
  ["Yarım gün izin", "YARIM_GUN", true, false],
  ["Saatlik izin", "SAAT", false, false],
  ["Mazeret izni", "GUN", false, false],
  ["Ücretsiz izin", "GUN", false, false],
  ["Sağlık raporu", "GUN", false, true],
];
const PERMISSION_TEMPLATES: [ad: string, aciklama: string, yetkiler: string[]][] = [
  ["Müdür yardımcısı", "Personel ve birim yönetimi; işten çıkarma ve yetki verme hariç",
    ["PERSONEL_GORUNTULE", "PERSONEL_EKLE", "PERSONEL_DUZENLE", "MESAI_DUZENLE", "MOLA_DUZENLE", "BIRIM_YONET", "GOREV_ATA"]],
  ["Ekip lideri", "Ekibini görür ve görev atar", ["PERSONEL_GORUNTULE", "GOREV_ATA"]],
  ["İnsan kaynakları", "İşe alma, işten çıkarma, mesai ve İK işlemleri",
    ["PERSONEL_GORUNTULE", "PERSONEL_EKLE", "PERSONEL_DUZENLE", "PERSONEL_CIKAR", "MESAI_DUZENLE", "IK"]],
  ["Muhasebe", "Bordro ve muhasebe raporları", ["PERSONEL_GORUNTULE", "MUHASEBE"]],
  ["Sistem yöneticisi", "Ofisler, cihazlar ve sistem sağlığı", ["SISTEM_YONETIMI"]],
  ["Pazarlama yöneticisi", "İş kataloğu, pazarlamacı eşleştirme, satış onayı ve satış ilanları", ["PAZARLAMA"]],
];

export async function membershipsOf(db: Db, email: string): Promise<MembershipsResponse> {
  const [uyelikler, davetler] = await Promise.all([
    queryRows<Membership>(db, sql`SELECT sirket_id, sirket_adi, tur, crm_personel_id, ad_soyad, yonetici, askida FROM gtts_uyelikler(${email})`),
    queryRows<{ id: string; sirket_adi: string; davet_eden: string; bitis: Date }>(db, sql`SELECT id, sirket_adi, davet_eden, bitis FROM gtts_davetler(${email})`),
  ]);
  return { uyelikler, davetler: davetler.map((d) => ({ ...d, bitis: d.bitis.toISOString() })) };
}

/** The founder heads the company (and so holds every permission in it) and is its first employee. */
export async function createCompany(db: Db, b: CompanyCreate): Promise<Membership> {
  const email = b.eposta.toLowerCase();
  const id = randomUUID();
  const personal = b.tur === "KISISEL";
  const agreement = personal ? null : b.sozlesme!;
  const name = personal ? "Kişisel alanım" : b.ad!;
  const no = await runInCompany(id, () =>
    db.transaction(async (tx) => {
      // Two clicks must not create two companies past the limit.
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`sirket-kur:${email}`}))`);
      const { rows } = await tx.execute<{ n: number }>(sql`SELECT gtts_kurdugu_sirketler(${email}, ${b.tur}) AS n`);
      if ((personal || !b.sinirsiz) && (rows[0]?.n ?? 0) >= (personal ? 1 : MAX_COMPANIES)) {
        throw new HttpError(409, personal ? "Kişisel alanın zaten var" : `En fazla ${MAX_COMPANIES} ekip ya da şirket kurabilirsin`);
      }
      await tx.execute(sql`INSERT INTO companies (id, ad, tur, kuran, sozlesme_surumu, sozlesme_zamani)
        VALUES (${id}, ${name}, ${b.tur}, ${email}, ${agreement}, ${agreement && sql`now()`})`);
      for (const [ad, birim, bakiyeden, ozel] of LEAVE_TYPES) {
        await tx.execute(sql`INSERT INTO leave_types (ad, birim, bakiyeden_duser, ozel_nitelikli) VALUES (${ad}, ${birim}, ${bakiyeden}, ${ozel})`);
      }
      for (const [ad, aciklama, yetkiler] of PERMISSION_TEMPLATES) {
        await tx.execute(sql`INSERT INTO permission_templates (ad, aciklama, yetkiler) VALUES (${ad}, ${aciklama}, ${sql.param(yetkiler)}::text[])`);
      }
      const kok = randomUUID();
      const birim = randomUUID();
      const kisi = randomUUID();
      const personelNo = await nextNumber(tx, "P");
      const bugun = businessDayOf(new Date(), TIME_ZONE);
      // Alone there are no fixed hours; a company starts with the usual week and changes it on the person's card.
      const saat = personal ? [null, null] : ["09:00", "18:00"];
      await tx.execute(sql`
        INSERT INTO employees (id, crm_personel_id, ad_soyad, eposta, calisma_turu, ulke, saat_dilimi, mesai_baslangic, mesai_bitis, esnek_mesai, ise_giris, aktif)
        VALUES (${kisi}, ${personelNo}, ${b.ad_soyad}, ${email}, 'TAM_ZAMANLI', 'TR', ${TIME_ZONE}, ${saat[0]}::time, ${saat[1]}::time, true, ${bugun}::date, true)`);
      await tx.execute(sql`
        INSERT INTO org_units (id, crm_birim_id, ad, tur, ust_birim_id, yonetici_id) VALUES
          (${kok}, 'B-0001', ${name}, 'SIRKET', NULL, ${kisi}), (${birim}, 'B-0002', ${personal ? "Benim" : "Genel"}, 'DEPARTMAN', ${kok}, ${kisi})`);
      await tx.execute(sql`INSERT INTO unit_memberships (employee_id, unit_id, baslangic) VALUES (${kisi}, ${birim}, ${bugun}::date)`);
      await audit(tx, kisi, "SIRKET_KUR", `company:${id}`, { ad: name, tur: b.tur, ...(agreement ? { sozlesme: agreement } : {}) });
      return personelNo;
    }),
  );
  return { sirket_id: id, sirket_adi: name, tur: b.tur, crm_personel_id: no, ad_soyad: b.ad_soyad, yonetici: true, askida: false };
}

/** Accepting makes the person an employee of the inviting company; the email must be the invited one. */
export async function answerInvite(db: Db, inviteId: string, b: { eposta: string; ad_soyad: string; kabul: boolean }): Promise<Membership | null> {
  const email = b.eposta.toLowerCase();
  const [davet] = await queryRows<{ sirket_id: string; sirket_adi: string }>(
    db, sql`SELECT sirket_id, sirket_adi FROM gtts_davetler(${email}) WHERE id = ${inviteId}`);
  if (!davet) throw new HttpError(404, "Davet bulunamadı ya da süresi doldu");
  return runInCompany(davet.sirket_id, () =>
    db.transaction(async (tx) => {
      const { rows } = await tx.execute<{ birim_id: string; davet_eden: string }>(sql`
        UPDATE company_invites SET durum = ${b.kabul ? "KABUL" : "RET"}, karar_zamani = now()
        WHERE id = ${inviteId} AND durum = 'BEKLIYOR' AND eposta = ${email} RETURNING birim_id, davet_eden`);
      if (!rows[0]) throw new HttpError(404, "Davet bulunamadı ya da süresi doldu");
      if (!b.kabul) return null;
      const varMi = await tx.execute(sql`SELECT 1 FROM employees WHERE lower(eposta) = ${email}`);
      if (varMi.rowCount) throw new HttpError(409, "Bu e-posta şirkette zaten kayıtlı; yöneticine haber ver");
      const kisi = randomUUID();
      const no = await nextNumber(tx, "P");
      const bugun = businessDayOf(new Date(), TIME_ZONE);
      await tx.execute(sql`
        INSERT INTO employees (id, crm_personel_id, ad_soyad, eposta, calisma_turu, ulke, saat_dilimi, mesai_baslangic, mesai_bitis, ise_giris, aktif)
        VALUES (${kisi}, ${no}, ${b.ad_soyad}, ${email}, 'TAM_ZAMANLI', 'TR', ${TIME_ZONE}, '09:00', '18:00', ${bugun}::date, true)`);
      await tx.execute(sql`INSERT INTO unit_memberships (employee_id, unit_id, baslangic) VALUES (${kisi}, ${rows[0].birim_id}, ${bugun}::date)`);
      await tx.execute(sql`UPDATE company_invites SET employee_id = ${kisi} WHERE id = ${inviteId}`);
      await audit(tx, kisi, "DAVET_KABUL", `employee:${kisi}`, { davet: inviteId, davet_eden: rows[0].davet_eden, personel_no: no });
      return { sirket_id: davet.sirket_id, sirket_adi: davet.sirket_adi, tur: "SIRKET" as const, crm_personel_id: no, ad_soyad: b.ad_soyad, yonetici: false, askida: false };
    }),
  );
}

/** Daily job: addresses of people who never joined are not kept. */
export async function purgeInvites(db: Db, now: Date): Promise<void> {
  await db.execute(sql`
    DELETE FROM company_invites WHERE durum <> 'KABUL' AND bitis < ${now.toISOString()}::timestamptz - make_interval(days => ${INVITE_KEEP_DAYS})`);
}

/** The card in EKYP: the person's own companies, today's hours and computers. */
export async function accountStatus(db: Db, email: string, now = new Date()): Promise<Omit<EkypAccountResponse, "indirme">> {
  const { uyelikler, davetler } = await membershipsOf(db, email);
  const out: Omit<EkypAccountResponse, "indirme"> = { uyelikler: [], davetler };
  for (const u of uyelikler.filter((x) => !x.askida)) {
    out.uyelikler.push(
      await runInCompany(u.sirket_id, async () => {
        const [kisi] = await queryRows<{ id: string; tur: string }>(
          db, sql`SELECT id, calisma_turu AS tur FROM employees WHERE crm_personel_id = ${u.crm_personel_id} AND aktif`);
        const emp = kisi?.tur === "TAM_ZAMANLI" ? await loadEmployee(db, kisi.id) : null;
        const bugun = emp ? (await currentDay(db, emp, businessDayOf(now, emp.saatDilimi), now)).ozet : null;
        const cihazlar = kisi
          ? await queryRows<{ id: string; ad: string | null; platform: "windows" | "macos" | "linux"; aktif: boolean; son: Date | null }>(db, sql`
              SELECT id, cihaz_adi AS ad, platform, aktif, son_baglanti AS son FROM devices
              WHERE employee_id = ${kisi.id} AND silinme_zamani IS NULL ORDER BY son_baglanti DESC NULLS LAST, kayit_zamani DESC`)
          : [];
        return {
          sirket_id: u.sirket_id,
          sirket_adi: u.sirket_adi,
          tur: u.tur,
          takip_acik: emp !== null && (await trackingOn(db, emp, now)),
          bugun: bugun && { net_calisma_sn: bugun.net_calisma_sn, gelis: bugun.gelis, devam_ediyor: bugun.devam_ediyor },
          cihazlar: cihazlar.map((c) => ({ id: c.id, ad: c.ad, platform: c.platform, durum: c.aktif ? ("AKTIF" as const) : ("DEVRE_DISI" as const), son_baglanti: c.son?.toISOString() ?? null })),
        };
      }),
    );
  }
  return out;
}

/** Pause or resume from the card in EKYP, only in a company the person works in. */
export async function setAccountTracking(db: Db, email: string, companyId: string, on: boolean): Promise<void> {
  const uyelik = (await membershipsOf(db, email)).uyelikler.find((u) => u.sirket_id === companyId.toLowerCase() && !u.askida);
  if (!uyelik) throw new HttpError(404, "Şirket bulunamadı");
  await runInCompany(uyelik.sirket_id, async () => {
    const [kisi] = await queryRows<{ id: string }>(
      db, sql`SELECT id FROM employees WHERE crm_personel_id = ${uyelik.crm_personel_id} AND aktif AND calisma_turu = 'TAM_ZAMANLI'`);
    const emp = kisi && (await loadEmployee(db, kisi.id));
    if (!emp) throw new HttpError(409, "Bu şirkette bilgisayar takibi yok");
    await setTracking(db, emp, on, null);
  });
}

/** The person removes one of their own computers: same effect as the administrator's delete (the agent wipes its identity). */
export async function disconnectDevice(db: Db, email: string, deviceId: string): Promise<void> {
  const [cihaz] = await queryRows<{ sirket: string | null }>(db, sql`SELECT gtts_cihaz_sirketi(${deviceId}::uuid) AS sirket`);
  if (!cihaz?.sirket) throw new HttpError(404, "Cihaz bulunamadı");
  await runInCompany(cihaz.sirket, () =>
    db.transaction(async (tx) => {
      const { rows } = await tx.execute<{ employee_id: string }>(sql`
        UPDATE devices d SET aktif = false, devre_disi_zamani = coalesce(devre_disi_zamani, now()), silinme_zamani = now(),
               silinme_gerekce = 'Kişi EKYP üzerinden bağlantısını kesti', komut_iletildi = NULL
        FROM employees e
        WHERE d.id = ${deviceId} AND d.silinme_zamani IS NULL AND e.id = d.employee_id AND e.aktif AND lower(e.eposta) = ${email.toLowerCase()}
        RETURNING d.employee_id`);
      // Someone else's computer looks the same as one that does not exist.
      if (!rows[0]) throw new HttpError(404, "Cihaz bulunamadı");
      await audit(tx, rows[0].employee_id, "CIHAZ_SILINDI", `device:${deviceId}`, { gerekce: "Kişi EKYP üzerinden bağlantısını kesti" });
    }),
  );
}
