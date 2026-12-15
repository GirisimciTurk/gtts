/**
 * Kişi bazında imha (şartname v2 → İmha): ayrılışının üzerinden 6 yıl geçmiş çalışanın verisi silinir.
 * Yalnızca imha hesabıyla çalışır (gtts_imha rolü + kilidi aşabilen depo anahtarı; araç:
 * tools/person-destroy.ts). Uygulama sunucusu bu kodu çağırmaz.
 *
 * Her kişi için:
 * 1. Eklerin dosyaları depodan bütün sürümleriyle silinir. Kilidi henüz bitmemiş bir dosya varsa ya da
 *    bir dosya silinemezse kişiye dokunulmaz; bir sonraki çalıştırmada yeniden denenir.
 * 2. Tek bir işlemde (transaction) PERSON_PLAN'daki satırlar silinir, çalışan satırı anonimleştirilir,
 *    tutanak (person_destructions) ve denetim kaydı yazılır.
 *
 * Kalanlar (KEPT): kişinin başkalarının kaydında yaptığı işlemler (onaylayan, yükleyen, görev açan,
 * vekalet, düzenlediği toplantı…). Bunlar o kişilerin saklama süresine tabidir; çalışan satırı bu yüzden
 * silinmez, kimliği (uuid) kalır ama ad, e-posta, doğum tarihi ve CRM numarası silinir.
 */
import { randomUUID } from "node:crypto";
import { sql, type SQL } from "drizzle-orm";
import { queryRows, type Db } from "../db/client.js";
import { runInCompany } from "../db/company.js";
import type { DestroyingStore } from "../attachments/store.js";

/** Saklama süresi: ayrılıştan sonra 6 yıl. */
export const RETENTION_YEARS = 6;

/** Denetim kaydında imha aracının "yapan"ı: bir kişi değil, sistem. */
export const SYSTEM_ACTOR = "00000000-0000-0000-0000-000000000000";

interface Step {
  tablo: string;
  /** Kişinin satırlarını silen sorgu; kişi kimliği `p`. Sıra yabancı anahtarlara göre: önce çocuklar. */
  sil: (p: string) => SQL;
  /** Bu adımın kapsadığı kişi kolonları (kapsam testi için): "tablo.kolon". */
  kolonlar: string[];
}

const mine = (tablo: string, kolon = "employee_id"): Step => ({
  tablo,
  sil: (p) => sql`DELETE FROM ${sql.identifier(tablo)} WHERE ${sql.identifier(kolon)} = ${p}`,
  kolonlar: [`${tablo}.${kolon}`],
});

/**
 * Silme planı. Kişinin kendisine ait (konusu olduğu) her satır burada; yeni bir tabloya kişi kolonu
 * eklendiğinde ya buraya ya da KEPT'e yazılmalıdır (test/person-destroy.int.test.ts denetler).
 */
export const PERSON_PLAN: Step[] = [
  mine("access_log", "hedef_employee"),
  {
    // Kişinin kayıtları hakkındaki denetim satırları (kişi, ekleri, izinleri, düzeltmeleri, saha
    // günleri, cihazları, beyanları, aldığı kupalar, sunumları). Kişinin başkaları için yaptığı işlemler (yapan) kalır.
    tablo: "audit_log",
    sil: (p) => sql`
      DELETE FROM audit_log WHERE hedef = 'employee:' || ${p}
        OR hedef IN (SELECT 'attachment:' || id FROM attachments WHERE employee_id = ${p})
        OR hedef IN (SELECT 'leave_request:' || id FROM leave_requests WHERE employee_id = ${p})
        OR hedef IN (SELECT 'correction:' || id FROM corrections WHERE employee_id = ${p})
        OR hedef IN (SELECT 'field_day:' || id FROM field_days WHERE employee_id = ${p})
        OR hedef IN (SELECT 'device:' || id FROM devices WHERE employee_id = ${p})
        OR hedef IN (SELECT 'work_declaration:' || id FROM work_declarations WHERE employee_id = ${p})
        -- Aldığı kupalar (verişin ve gizlenişin kaydı alanı adlandırır) ve sahnesi silinen Demo Day sunumları.
        OR hedef IN (SELECT 'recognition:' || id FROM recognitions WHERE alan_id = ${p})
        OR hedef IN (SELECT 'demo_entry:' || id FROM demo_entries WHERE sahip_id = ${p})`,
    kolonlar: [],
  },
  {
    // The invitation this person accepted (their e-mail address).
    tablo: "company_invites",
    sil: (p) => sql`DELETE FROM company_invites WHERE employee_id = ${p}`,
    kolonlar: ["company_invites.employee_id"],
  },
  {
    tablo: "attachment_destructions",
    sil: (p) => sql`DELETE FROM attachment_destructions WHERE attachment_id IN (SELECT id FROM attachments WHERE employee_id = ${p})`,
    kolonlar: [],
  },
  {
    tablo: "meeting_invites",
    sil: (p) => sql`
      DELETE FROM meeting_invites WHERE employee_id = ${p}
        OR calendar_event_id IN (SELECT id FROM calendar_events WHERE employee_id = ${p})`,
    kolonlar: ["meeting_invites.employee_id"],
  },
  mine("time_entries"),
  mine("allocations"),
  mine("classifications"),
  mine("collection_overrides"),
  mine("timer_events"),
  mine("daily_summaries"),
  mine("recompute_queue"),
  {
    tablo: "daily_plan_items",
    sil: (p) => sql`DELETE FROM daily_plan_items WHERE plan_id IN (SELECT id FROM daily_plans WHERE employee_id = ${p})`,
    kolonlar: [],
  },
  mine("daily_plans"),
  mine("leave_balances"),
  mine("leave_requests"),
  mine("corrections"),
  mine("timesheet_approvals"),
  mine("recognitions", "alan_id"),
  // Soru Sor: yanıtları silinir (seçilen yanıtsa sorudaki seçim boşalır); adıyla sorduğu sorular başkalarının
  // yanıtlarıyla birlikte kalır, soran boşalır (soru anonim görünür; Merak sorusu yayımlayansız kalır).
  mine("question_answers", "yazan_id"),
  {
    tablo: "questions",
    sil: (p) => sql`UPDATE questions SET soran_id = NULL, anonim = (tur = 'SORU') WHERE soran_id = ${p}`,
    kolonlar: ["questions.soran_id"],
  },
  // Hakediş: kalemleri, hakedişleri ve ödeme profili silinir (kişi yasal saklama süresi dolmadan imha edilmez).
  // Kahve Ruleti: katılımı ve eşleşme üyeliği silinir (eşleşme öbür üyelerle kalır).
  mine("coffee_optins"),
  mine("coffee_members"),
  // Demo Day: oyları, işine verilen oylar, işi ve teşekkür notu silinir; aday gösterdiği başkasının işinde gösteren boşalır.
  mine("demo_votes"),
  {
    tablo: "demo_votes",
    sil: (p) => sql`DELETE FROM demo_votes WHERE entry_id IN (SELECT id FROM demo_entries WHERE sahip_id = ${p})`,
    kolonlar: [],
  },
  mine("demo_entries", "sahip_id"),
  {
    tablo: "demo_entries",
    sil: (p) => sql`UPDATE demo_entries SET oneren_id = NULL WHERE oneren_id = ${p}`,
    kolonlar: ["demo_entries.oneren_id"],
  },
  mine("demo_thanks"),
  mine("payout_lines"),
  mine("payouts"),
  mine("payment_profiles"),
  // Başarı Puanı kalemleri ve ödülleri kişinindir, silinir (onur listesinden de çıkar).
  mine("achievement_entries"),
  mine("achievement_awards"),
  // İş beyanı ve Açık Görev Pazarı: beyanları silinir; üstlendiği ilan şirket kaydı olarak kalır, üstlenen
  // boşalır (ilanın kartı da kalır).
  // Pazarlamacı: satabileceği işlere eşleşmeleri silinir (katalog şirket kaydıdır).
  mine("marketer_offerings"),
  mine("work_declarations"),
  {
    tablo: "bounties",
    sil: (p) => sql`UPDATE bounties SET alan_id = NULL WHERE alan_id = ${p}`,
    kolonlar: ["bounties.alan_id"],
  },
  mine("field_days"),
  mine("overtime_decisions"),
  mine("shift_assignments"),
  mine("office_network_sightings"),
  mine("meeting_attendees"),
  mine("calendar_events"),
  mine("attachments"),
  mine("notifications", "alici_id"),
  mine("employee_preferences"),
  mine("unit_memberships"),
  mine("permission_assignments"),
  mine("permission_revokes"),
  {
    // Kişiye atanmış görevler; başka bir çalışanın kaydı (zaman, plan, ek) görevi gösteriyorsa kalır.
    tablo: "tasks",
    sil: (p) => sql`
      DELETE FROM tasks t WHERE t.atanan_id = ${p}
        AND NOT EXISTS (SELECT 1 FROM time_entries x WHERE x.task_id = t.id)
        AND NOT EXISTS (SELECT 1 FROM allocations x WHERE x.task_id = t.id)
        AND NOT EXISTS (SELECT 1 FROM timer_events x WHERE x.task_id = t.id)
        AND NOT EXISTS (SELECT 1 FROM daily_plan_items x WHERE x.task_id = t.id)
        AND NOT EXISTS (SELECT 1 FROM work_declarations x WHERE x.task_id = t.id)
        AND NOT EXISTS (SELECT 1 FROM bounties x WHERE x.task_id = t.id)
        AND NOT EXISTS (SELECT 1 FROM marketing_sales x WHERE x.task_id = t.id)
        AND NOT EXISTS (SELECT 1 FROM attachments x WHERE x.kayit_turu = 'GOREV' AND x.kayit_id = t.id)`,
    kolonlar: ["tasks.atanan_id"],
  },
  mine("agent_events"),
  mine("issue_reports"),
  mine("error_reports"),
  {
    tablo: "agent_event_ids",
    sil: (p) => sql`DELETE FROM agent_event_ids WHERE device_id IN (SELECT id FROM devices WHERE employee_id = ${p})`,
    kolonlar: [],
  },
  mine("devices"),
];

/** Kalan kişi kolonları ve gerekçesi: kişinin başkalarının kaydında yaptığı işlemler. */
export const KEPT: Record<string, string> = {
  "access_log.goruntuleyen": "başkasının verisini görüntülemesi: görüntülenen kişinin denetim kaydı",
  "audit_log.yapan": "başkaları için yaptığı işlem: o kişilerin denetim kaydı",
  "company_invites.davet_eden": "gönderdiği davet: davet edilen kişinin kaydı",
  "attachments.yukleyen": "başkasının kaydına yüklediği ek: o kişinin kanıtı",
  "attachment_destructions.talep_eden": "başkasının ekinin imha emri: tutanak",
  "calendar_events.olusturan": "başkası için oluşturduğu toplantı kaydı",
  "corrections.talep_eden": "başkası adına talep (yönetici)",
  "corrections.onaylayan": "başkasının düzeltmesine verdiği karar",
  "leave_requests.talep_eden": "başkası adına izin girişi (İK)",
  "leave_requests.onaylayan": "başkasının iznine verdiği karar",
  "field_days.onaylayan": "başkasının saha gününe verdiği karar",
  "overtime_decisions.karar_veren": "başkasının fazla çalışmasına verdiği karar",
  "shift_assignments.atayan": "başkasına atadığı vardiya: o kişinin çalışma takvimi",
  "tasks.olusturan_id": "başkasına açtığı görev",
  "delegations.veren_id": "vekalet: vekilin yetki kaydıyla birlikte saklanır",
  "delegations.vekil_id": "vekalet: verenin yetki kaydıyla birlikte saklanır",
  "meetings.duzenleyen_id": "düzenlediği toplantı: katılımcıların kaydı",
  "holidays.onaylayan": "şirket tatil takvimi",
  "holidays.degistiren": "şirket tatil takvimi",
  "holiday_calendars.onaylayan": "şirket tatil takvimi",
  "api_clients.olusturan": "API istemcisi tanımı (şirket kaydı)",
  "permission_assignments.veren_id": "başkasına verdiği yetki: o kişinin yetki kaydı",
  "offices.mudur_id": "organizasyon yapısı",
  "org_units.yonetici_id": "organizasyon yapısı",
  "person_destructions.employee_id": "imha tutanağı",
  "issue_reports.kapatan": "başkasının sorun bildirimini kapatması: o kişinin kaydı",
  "recognitions.veren_id": "başkasına verdiği takdir kupası: alanın kaydı",
  "recognitions.gizleyen": "başkasının kupasını gizlemesi (İK): o kişinin kaydı",
  "questions.gizleyen": "başkasının sorusunu gizlemesi (İK): soru-cevap kaydı",
  "question_answers.gizleyen": "başkasının yanıtını gizlemesi (İK): soru-cevap kaydı",
  "work_declarations.karar_veren_id": "başkasının iş beyanına verdiği karar: o kişinin hakediş kaydı",
  "bounties.yayimlayan_id": "yayımladığı açık görev ilanı: şirket kaydı, üstlenenin hakedişi",
  "payment_profiles.guncelleyen": "başkasının ödeme profilini güncelleyen muhasebeci: o kişinin kaydı",
  "payment_profiles.vergi_kaydi_dogrulayan": "başkasının vergi kaydını doğrulayan muhasebeci: o kişinin ödeme kaydı",
  "payout_runs.kesinlestiren_id": "ayın hakedişini kesinleştiren muhasebeci: şirketin ödeme kaydı",
  "sales_offerings.olusturan_id": "satılan işler kataloğuna eklediği iş: şirket kaydı",
  "marketer_offerings.atayan_id": "pazarlamacıyı bir işe eşlemesi: pazarlamacının kaydı",
  "marketing_customers.pazarlamaci_id": "pazarlamacının kaydettiği müşteri: şirketin ticari kaydı, kişi satırı anonimleşir",
  "marketing_sales.pazarlamaci_id": "pazarlamacının bildirdiği satış: komisyonun dayanağı mali kayıt, kişi satırı anonimleşir",
  "marketing_sales.karar_veren_id": "satış kararı: pazarlamacının kaydı",
  "marketing_collections.giren_id": "muhasebenin girdiği tahsilat: şirketin mali kaydı",
  "marketing_listings.alan_id": "üstlendiği satış ilanı: şirket kaydı, ilan primi ödemesinin dayanağı",
  "marketing_listings.yayimlayan_id": "yayımladığı satış ilanı: şirket kaydı",
  "demo_days.guncelleyen": "Demo Day oturum bağlantısını güncelleyen İK: şirket kaydı",
  "error_resolutions.cozen": "hatayı çözüldü işaretlemesi: sistem kaydı",
};

export interface DuePerson {
  id: string;
  sirket_id: string;
  crm_personel_id: string;
  ayrilis: string;
}

/** Saklama süresi dolmuş, henüz imha edilmemiş çalışanlar (bugün, çalışanın saat diliminde). */
export async function duePersons(db: Db, now: Date): Promise<DuePerson[]> {
  return queryRows<DuePerson>(
    db,
    sql`SELECT id, sirket_id, crm_personel_id, ayrilis::text AS ayrilis FROM employees
        WHERE ayrilis IS NOT NULL AND imha_zamani IS NULL
          AND (ayrilis + make_interval(years => ${RETENTION_YEARS}))::date <= (${now.toISOString()}::timestamptz AT TIME ZONE saat_dilimi)::date
        ORDER BY ayrilis, id`,
  );
}

export interface PersonDestructionResult {
  employee_id: string;
  crm_personel_id: string;
  /** Tutanak numarası; hata varsa yok. */
  tutanak?: string;
  silinen: Record<string, number>;
  dosya_sayisi: number;
  silinen_surum: number;
  hata?: string;
}

export async function destroyPersons(db: Db, store: DestroyingStore, operator: string, now = new Date()): Promise<{
  kisiler: PersonDestructionResult[];
  kaldirilan_bolumler: string[];
}> {
  const kisiler: PersonDestructionResult[] = [];
  for (const p of await duePersons(db, now)) kisiler.push(await runInCompany(p.sirket_id, () => destroyPerson(db, store, operator, p, now)));
  // Bir önceki aydan eski, boşalmış ham olay bölümleri.
  const oncesi = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1)).toISOString().slice(0, 10);
  const bolumler = await queryRows<{ ad: string }>(db, sql`SELECT gtts_drop_empty_event_partitions(${oncesi}::date) AS ad`);
  return { kisiler, kaldirilan_bolumler: bolumler.map((b) => b.ad) };
}

async function destroyPerson(db: Db, store: DestroyingStore, operator: string, p: DuePerson, now: Date): Promise<PersonDestructionResult> {
  const out: PersonDestructionResult = { employee_id: p.id, crm_personel_id: p.crm_personel_id, silinen: {}, dosya_sayisi: 0, silinen_surum: 0 };
  const files = await queryRows<{ id: string; depo_anahtari: string; kilit_bitis: Date }>(
    db,
    sql`SELECT id, depo_anahtari, kilit_bitis FROM attachments WHERE employee_id = ${p.id} AND durum <> 'IMHA' ORDER BY id`,
  );
  const locked = files.filter((f) => f.kilit_bitis > now);
  if (locked.length) {
    out.hata = `${locked.length} dosyanın kilidi henüz bitmedi (en geç ${locked.map((f) => f.kilit_bitis.toISOString()).sort().at(-1)})`;
    return out;
  }
  for (const f of files) {
    try {
      out.silinen_surum += await store.destroy(f.depo_anahtari);
    } catch (err) {
      const code = (err as { code?: string }).code ?? (err as { name?: string }).name;
      // Nesne zaten yoksa silinmiş sayılır; başka hatada kişi bekler.
      if (code !== "ENOENT" && code !== "NoSuchKey") {
        out.hata = `ek ${f.id} silinemedi: ${String((err as Error).message ?? err)}`;
        return out;
      }
    }
    out.dosya_sayisi++;
  }

  const id = randomUUID();
  await db.transaction(async (tx) => {
    for (const step of PERSON_PLAN) {
      const r = await tx.execute(step.sil(p.id));
      out.silinen[step.tablo] = (out.silinen[step.tablo] ?? 0) + (r.rowCount ?? 0);
    }
    await tx.execute(sql`
      UPDATE employees SET crm_personel_id = ${`IMHA-${p.id}`}, ad_soyad = NULL, eposta = NULL, dogum_tarihi = NULL, sehir = NULL,
        ise_giris = NULL, mesai_baslangic = NULL, mesai_bitis = NULL, aktif = false, ik_rolu_goruldu = NULL,
        son_ozet_tarihi = NULL, imha_zamani = ${now.toISOString()}::timestamptz
      WHERE id = ${p.id}`);
    await tx.execute(sql`
      INSERT INTO person_destructions (id, employee_id, crm_personel_id, ayrilis, imha_zamani, imha_hesabi, silinen, dosya_sayisi, silinen_surum)
      VALUES (${id}, ${p.id}, ${p.crm_personel_id}, ${p.ayrilis}::date, ${now.toISOString()}::timestamptz, ${operator},
              ${JSON.stringify(out.silinen)}::jsonb, ${out.dosya_sayisi}, ${out.silinen_surum})`);
    await tx.execute(sql`
      INSERT INTO audit_log (yapan, islem, hedef, ayrinti)
      VALUES (${SYSTEM_ACTOR}, 'KISI_IMHA', ${`person_destruction:${id}`},
              ${JSON.stringify({ imha_hesabi: operator, ayrilis: p.ayrilis, dosya_sayisi: out.dosya_sayisi })}::jsonb)`);
  });
  out.tutanak = id;
  return out;
}
