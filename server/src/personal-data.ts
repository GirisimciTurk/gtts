/**
 * "Verilerimi indir" (KVKK m.11: kişinin hakkında işlenen verileri öğrenme hakkı). SyncHUB'ın kişi hakkında
 * tuttuğu bütün satırlar tek bir JSON dosyasında: kişinin özne olduğu kayıtlar (olayları, günlük özetleri,
 * izinleri, cihazları, bildirimleri, kim verisini görüntüledi...). Kişinin başkaları hakkında yaptığı
 * işlemler (onayladığı izinler, atadığı görevler, görüntülediği kişiler) dahil değildir: onlar o
 * kişilerin verisidir. İç kayıtlar (hesaplama kuyruğu, imha kaydı) ve anahtar, parmak izi gibi teknik
 * sütunlar da dahil değildir.
 *
 * Yeni bir tabloya çalışan sütunu eklenince test (personal-data.int.test.ts) onu SECTIONS'a ya da
 * NOT_EXPORTED'a eklemeden geçmez: dışa aktarmadan sessizce düşmesin.
 */
import { sql, type SQL } from "drizzle-orm";
import { queryRows, type Db } from "./db/client.js";

type Section = {
  /** Dosyadaki bölüm adı. */
  ad: string;
  aciklama: string;
  tablo: string;
  /** Kişinin özne olduğu sütun ("tablo.sütun"); türetilmiş bölümlerde yok. */
  konu?: string;
  kosul: (me: string) => SQL;
  sira?: string;
};

const by = (tablo: string, sutun: string, ad: string, aciklama: string, sira?: string): Section => ({
  ad,
  aciklama,
  tablo,
  konu: `${tablo}.${sutun}`,
  kosul: (me) => sql`${sql.identifier(sutun)} = ${me}`,
  sira,
});

export const SECTIONS: Section[] = [
  by("unit_memberships", "employee_id", "birimler", "Bağlı olduğunuz birimler ve tarihleri"),
  by("employee_preferences", "employee_id", "tercihler", "Dil, bölge ve biçim tercihleriniz"),
  by("permission_assignments", "employee_id", "yetkiler", "Size verilen yetkiler ve rol şablonları"),
  by("permission_revokes", "employee_id", "kaldirilan_yetkiler", "Şablondan gelip sizden kaldırılan yetkiler"),
  by("company_invites", "employee_id", "sirket_daveti", "Şirkete katılırken kabul ettiğiniz davet"),
  by("delegations", "veren_id", "vekaletler_verdiginiz", "Yerinize vekil bıraktığınız dönemler"),
  by("delegations", "vekil_id", "vekaletler_aldiginiz", "Başkasına vekil olduğunuz dönemler"),
  by("shift_assignments", "employee_id", "vardiyalar", "Size atanan vardiyalar"),
  by("devices", "employee_id", "cihazlar", "Kayıtlı bilgisayarlarınız ve durumları"),
  by("collection_overrides", "employee_id", "toplama_istisnalari", "Kişisel cihazınız için tanımlanan toplama istisnaları"),
  by("agent_events", "employee_id", "ajan_olaylari", "Bilgisayarlarınızdaki ajanın gönderdiği olaylar (oturum, kilit, etkin/boşta, uyku)", "cihaz_zamani"),
  by("office_network_sightings", "employee_id", "ofis_agi_gorulmeleri", "Hangi gün hangi ofis ağında (ağ geçidi MAC'i) görüldüğünüz", "gun"),
  by("classifications", "employee_id", "siniflandirmalar", "Olaylarınızın sınıflandırılması (iş, mola, kişisel)"),
  by("daily_summaries", "employee_id", "gunluk_ozetler", "Gün gün çalışma özetleriniz", "is_gunu"),
  by("corrections", "employee_id", "duzeltmeler", "Kayıtlarınızda yapılan ya da istediğiniz düzeltmeler", "talep_zamani"),
  by("timesheet_approvals", "employee_id", "puantaj_kararlari", "Aylık puantajınız için verdiğiniz onay ve itirazlar", "zaman"),
  by("recognitions", "alan_id", "aldiginiz_kupalar", "Size verilen takdir kupaları, gerekçeleri ve puanları", "zaman"),
  by("recognitions", "veren_id", "verdiginiz_kupalar", "İş arkadaşlarınıza verdiğiniz takdir kupaları", "zaman"),
  by("questions", "soran_id", "sordugunuz_sorular", "Soru Sor'da adınızla sorduğunuz sorular (anonim sorular kimseyle ilişkilendirilmez, burada yoktur)", "zaman"),
  by("question_answers", "yazan_id", "yanitlariniz", "Soru Sor'da yazdığınız yanıtlar", "zaman"),
  by("work_declarations", "employee_id", "is_beyanlariniz", "Görev kartlarına beyan ettiğiniz haftalık süre ve teslimler, kararları ve fikri mülkiyet devri onaylarınız", "hafta"),
  by("bounties", "alan_id", "ustlendiginiz_acik_gorevler", "Açık Görev Pazarından üstlendiğiniz işler", "alinma_zamani"),
  by("bounties", "yayimlayan_id", "yayimladiginiz_acik_gorevler", "Açık Görev Pazarında yayımladığınız ilanlar", "zaman"),
  by("achievement_entries", "employee_id", "basari_puani_kalemleriniz", "Başarı Puanınızın günlük kalemleri: çalışma saati, tamamlanan kartlar, kupalar", "gun"),
  by("coffee_optins", "employee_id", "kahve_ruleti_katiliminiz", "Kahve Ruleti'ne katıldığınız an"),
  by("coffee_members", "employee_id", "kahve_eslesmeleriniz", "Kahve Ruleti eşleşmeleriniz ve görüştük dediğiniz an", "hafta"),
  by("demo_entries", "sahip_id", "demo_day_isleriniz", "Demo Day'e aday gösterilen işleriniz ve sahne sırası", "zaman"),
  by("demo_entries", "oneren_id", "demo_day_onerileriniz", "Demo Day'e aday gösterdiğiniz işler", "zaman"),
  by("demo_votes", "employee_id", "demo_day_oylariniz", "Demo Day alkış oylarınız", "hafta"),
  by("demo_thanks", "employee_id", "demo_day_tesekkurleriniz", "Haftanın En İyisi olarak yazdığınız Demo Day teşekkür notları", "hafta"),
  by("payment_profiles", "employee_id", "odeme_profiliniz", "Ödeme profiliniz: ülke, para birimi, saatlik ücret, belge türü, vergi kaydının doğrulandığı gün"),
  by("payouts", "employee_id", "hakedisleriniz", "Kesinleşen aylık hakedişleriniz", "ay"),
  by("payout_lines", "employee_id", "hakedis_kalemleriniz", "Hakedişlerinizin kalemleri: saat, story point, kupa, Açık Görev ve başarı ödülleri", "gun"),
  by("achievement_awards", "employee_id", "basari_odulleriniz", "Günün Yıldızı, Haftanın En İyisi ve aylık kademe ödülleriniz", "donem"),
  by("marketer_offerings", "employee_id", "satabileceginiz_isler", "Pazarlamacı olarak satabileceğiniz işler ve eşlendiğiniz an", "zaman"),
  by("marketing_customers", "pazarlamaci_id", "musterileriniz", "Pazarlamacı olarak kaydettiğiniz müşteriler ve koruma süreleri", "zaman"),
  by("marketing_listings", "alan_id", "ustlendiginiz_ilanlar", "Üstlendiğiniz satış ilanları", "alma_zamani"),
  by("marketing_sales", "pazarlamaci_id", "satislariniz", "Bildirdiğiniz satışlar, kararları ve kilitlenen komisyon oranları", "zaman"),
  by("overtime_decisions", "employee_id", "fazla_calisma_kararlari", "Fazla çalışma onayları ve kararları"),
  by("field_days", "employee_id", "saha_gunleri", "Saha (ofis dışı) çalışma günleriniz"),
  by("leave_requests", "employee_id", "izin_talepleri", "İzin talepleriniz ve kararları", "talep_zamani"),
  by("leave_balances", "employee_id", "izin_bakiyesi", "İzin hakkı ve kullanım hareketleriniz"),
  by("attachments", "employee_id", "ekler", "Yüklediğiniz belgelerin bilgileri (dosyanın kendisi panelden indirilir)", "yukleme_zamani"),
  by("tasks", "atanan_id", "gorevler", "Size atanan görevler", "olusturma_zamani"),
  by("allocations", "employee_id", "gorev_paylari", "Görevlere ayrılan süre payları"),
  by("time_entries", "employee_id", "zaman_kayitlari", "Görev ve projelere yazılan süreler"),
  by("timer_events", "employee_id", "zamanlayici", "Görev zamanlayıcısı başlat/durdur kayıtları"),
  by("daily_plans", "employee_id", "gunluk_planlar", "Günlük planlarınız"),
  {
    ad: "gunluk_plan_maddeleri",
    aciklama: "Günlük planlarınızdaki görevler",
    tablo: "daily_plan_items",
    kosul: (me) => sql`plan_id IN (SELECT id FROM daily_plans WHERE employee_id = ${me})`,
  },
  by("calendar_events", "employee_id", "takvim", "Takviminizdeki etkinlikler", "baslangic"),
  by("meeting_attendees", "employee_id", "toplanti_katilimlari", "Katıldığınız toplantılar"),
  by("meeting_invites", "employee_id", "toplanti_davetleri", "Toplantı davetleriniz"),
  {
    ad: "toplantilar",
    aciklama: "Katılımcısı olduğunuz toplantıların bilgileri",
    tablo: "meetings",
    kosul: (me) => sql`id IN (SELECT meeting_id FROM meeting_attendees WHERE employee_id = ${me})`,
    sira: "baslangic",
  },
  by("notifications", "alici_id", "bildirimler", "Size gönderilen bildirimler", "olusturma"),
  by("issue_reports", "employee_id", "sorun_bildirimleri", "Bildirdiğiniz sorunlar ve eklenen tanılama bilgisi", "olusturma"),
  by("error_reports", "employee_id", "hata_kayitlari", "Uygulamanın cihazınızda ya da oturumunuzda kendiliğinden kaydettiği hatalar", "son_zaman"),
  by("access_log", "hedef_employee", "verinizi_goruntuleyenler", "Verinizi kimin, ne zaman ve neden görüntülediği", "zaman"),
];

/** Kişiye bağlı olup dışa aktarılmayan sütunlar ve nedeni. */
export const NOT_EXPORTED: Record<string, string> = {
  "access_log.goruntuleyen": "kişinin başkalarının verisini görüntülemesi: o kişilerin verisi",
  "company_invites.davet_eden": "gönderilen davet: davet edilen kişinin verisi",
  "api_clients.olusturan": "yönetim işlemi (rapor istemcisi oluşturan)",
  "attachment_destructions.talep_eden": "yönetim işlemi (ek imha talebi)",
  "calendar_events.olusturan": "başkasının takvimine eklenen etkinlik: o kişinin verisi",
  "holiday_calendars.onaylayan": "yönetim işlemi (tatil takvimi onayı)",
  "holidays.degistiren": "yönetim işlemi (tatil değişikliği)",
  "holidays.onaylayan": "yönetim işlemi (tatil onayı)",
  "meetings.duzenleyen_id": "düzenlenen toplantılar; kişinin katıldıkları 'toplantilar' bölümünde",
  "offices.mudur_id": "ofis bilgisi (kişi ofis müdürü)",
  "org_units.yonetici_id": "birim bilgisi (kişi birim yöneticisi)",
  "overtime_decisions.karar_veren": "başkası hakkında verilen karar: o kişinin verisi",
  "permission_assignments.veren_id": "başkasına verilen yetki: o kişinin verisi",
  "person_destructions.employee_id": "imha kaydı (kişi imha edilince verisi yoktur)",
  "recompute_queue.employee_id": "iç hesaplama kuyruğu",
  "shift_assignments.atayan": "başkasına atanan vardiya: o kişinin verisi",
  "issue_reports.kapatan": "başkasının sorun bildirimini kapatması: o kişinin verisi",
  "recognitions.gizleyen": "başkasının kupasını gizlemesi (İK): o kişinin verisi",
  "questions.gizleyen": "başkasının sorusunu gizlemesi (İK): soru-cevap kaydı",
  "work_declarations.karar_veren_id": "başkasının iş beyanına verdiği karar: o kişinin verisi",
  "payment_profiles.guncelleyen": "başkasının ödeme profilini güncellemesi: o kişinin verisi",
  "payment_profiles.vergi_kaydi_dogrulayan": "başkasının vergi kaydını doğrulaması: o kişinin verisi",
  "payout_runs.kesinlestiren_id": "ayın hakedişini kesinleştirmesi: şirketin ödeme kaydı, kişiye ait veri değil",
  "sales_offerings.olusturan_id": "satılan işler kataloğuna iş eklemesi: şirket kaydı, kişiye ait veri değil",
  "marketer_offerings.atayan_id": "pazarlamacıyı bir işe eşlemesi: pazarlamacının verisi",
  "marketing_sales.karar_veren_id": "satış kararı: pazarlamacının verisi",
  "marketing_collections.giren_id": "muhasebenin girdiği tahsilat: şirketin mali kaydı, kişiye ait veri değil",
  "marketing_listings.yayimlayan_id": "satış ilanı yayımlaması: şirket kaydı, kişiye ait veri değil",
  "demo_days.guncelleyen": "Demo Day oturum bağlantısını güncellemesi (İK): şirket kaydı, kişiye ait veri değil",
  "question_answers.gizleyen": "başkasının yanıtını gizlemesi (İK): soru-cevap kaydı",
  "error_resolutions.cozen": "yönetim işlemi (hatayı çözüldü işaretleme)",
  "tasks.olusturan_id": "başkasına atanan görev: o kişinin verisi; kendine atadıkları 'gorevler' bölümünde",
};

/** Teknik sütunlar: depolama anahtarı, sertifika parmak izi, tekilleştirme anahtarı. */
const HIDDEN = /anahtar|parmakizi|sifre|parola|token|secret/;

export type PersonalData = {
  bicim: "gtts-kisisel-veri/1";
  olusturma: string;
  aciklama: string;
  kisi: Record<string, unknown>;
  bolumler: { ad: string; aciklama: string; satirlar: Record<string, unknown>[] }[];
};

/** Postgres dizi metni ("{a,b}"): drizzle JS dizisini demete açar. Adlar yalnızca harf ve alt çizgi. */
const textArray = (xs: string[]) => `{${xs.join(",")}}`;

export async function personalData(db: Db, employeeId: string, now = new Date()): Promise<PersonalData> {
  const tablolar = [...new Set(["employees", ...SECTIONS.map((s) => s.tablo)])];
  const sutunlar = await queryRows<{ tablo: string; sutun: string }>(
    db,
    sql`SELECT table_name AS tablo, column_name AS sutun FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = ANY(${textArray(tablolar)}::text[])`,
  );
  const gizli = (tablo: string) => textArray(sutunlar.filter((c) => c.tablo === tablo && HIDDEN.test(c.sutun)).map((c) => c.sutun));

  const [kisi] = await queryRows<{ satir: Record<string, unknown> }>(
    db,
    sql`SELECT to_jsonb(t) - ${gizli("employees")}::text[] AS satir FROM employees t WHERE id = ${employeeId}`,
  );
  const bolumler: PersonalData["bolumler"] = [];
  for (const s of SECTIONS) {
    const sira = s.sira ? sql` ORDER BY ${sql.identifier(s.sira)}` : sql``;
    const rows = await queryRows<{ satir: Record<string, unknown> }>(
      db,
      sql`SELECT to_jsonb(t) - ${gizli(s.tablo)}::text[] AS satir FROM ${sql.identifier(s.tablo)} t WHERE ${s.kosul(employeeId)}${sira}`,
    );
    bolumler.push({ ad: s.ad, aciklama: s.aciklama, satirlar: rows.map((r) => r.satir) });
  }
  return {
    bicim: "gtts-kisisel-veri/1",
    olusturma: now.toISOString(),
    aciklama:
      "SyncHUB'ın hakkınızda tuttuğu kayıtlar (KVKK m.11). Her bölüm bir veri türüdür; satırlar veritabanındaki " +
      "hâliyle. Başkaları hakkında yaptığınız işlemler (onaylar, atamalar) o kişilerin verisi olduğu için yoktur.",
    kisi: kisi?.satir ?? {},
    bolumler,
  };
}
