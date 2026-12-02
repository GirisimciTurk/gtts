/**
 * Toplantı yükü. Şartname v2 → CRM ekranları ("Toplantı yükü"): kişi ve ekip başına haftalık
 * toplantı saati, toplantıların mesaiye oranı; yöneticiler, yalnızca kendi alt birimleri.
 *
 * Kaynak, birimlere harcanan zaman raporuyla aynıdır (`entries`): kapanmış günlerin mola dışı
 * aralıkları, yazıldığı tarihteki birime göre. Oran, toplantı süresinin net çalışmaya (mola dışı
 * süre) oranıdır. Haftalık ortalama, kişinin (ya da ekibin) çalıştığı haftalar üzerinden alınır:
 * izinli bir hafta ortalamayı düşürmez.
 */
import { sql } from "drizzle-orm";
import type { MeetingLoadResponse, Preferences } from "@gtts/api";
import { queryRows, type Db } from "../db/client.js";
import { entries, periods } from "./time-by.js";
import type { Sayfa, SayiBicimi } from "./xlsx.js";

type Toplam = { toplanti: number; calisma: number; haftalik: number[]; calisilan: Set<number> };

export async function meetingLoad(db: Db, from: string, to: string, kapsam: string[]): Promise<MeetingLoadResponse> {
  const haftalar = periods(from, to, "hafta");
  const rows = await queryRows<{
    employee_id: string; unit_id: string; hafta: string; son_gun: string; toplanti: number; calisma: number;
  }>(
    db,
    sql`SELECT g.employee_id, g.unit_id::text,
               to_char(date_trunc('week', g.is_gunu), 'YYYY-MM-DD') AS hafta,
               to_char(MAX(g.is_gunu), 'YYYY-MM-DD') AS son_gun,
               COALESCE(SUM(g.sn) FILTER (WHERE g.kategori = 'TOPLANTI'), 0)::int AS toplanti,
               SUM(g.sn)::int AS calisma
        FROM ${entries(kapsam, from, to)} g
        GROUP BY 1, 2, 3`,
  );

  const idx = new Map(haftalar.map((h, i) => [h, i]));
  const yeni = (): Toplam => ({ toplanti: 0, calisma: 0, haftalik: haftalar.map(() => 0), calisilan: new Set() });
  const ekle = (t: Toplam, r: (typeof rows)[number]) => {
    const i = idx.get(r.hafta) ?? 0;
    t.toplanti += r.toplanti;
    t.calisma += r.calisma;
    t.haftalik[i] = (t.haftalik[i] ?? 0) + r.toplanti;
    if (r.calisma > 0) t.calisilan.add(i);
  };
  const kisiler = new Map<string, Toplam & { birim: string; sonGun: string }>();
  const ekipler = new Map<string, Toplam & { kisiler: Set<string> }>();
  const toplam = yeni();
  const herkes = new Set<string>();
  for (const r of rows) {
    let k = kisiler.get(r.employee_id);
    if (!k) kisiler.set(r.employee_id, (k = { ...yeni(), birim: r.unit_id, sonGun: r.son_gun }));
    if (r.son_gun > k.sonGun) Object.assign(k, { birim: r.unit_id, sonGun: r.son_gun });
    ekle(k, r);
    let e = ekipler.get(r.unit_id);
    if (!e) ekipler.set(r.unit_id, (e = { ...yeni(), kisiler: new Set() }));
    ekle(e, r);
    e.kisiler.add(r.employee_id);
    ekle(toplam, r);
    herkes.add(r.employee_id);
  }

  const uuidler = (ids: Iterable<string>) => sql`ARRAY[${sql.join([...ids].map((x) => sql`${x}::uuid`).concat(sql`NULL::uuid`), sql`, `)}]`;
  const [kisiBilgi, birimBilgi] = await Promise.all([
    queryRows<{ id: string; crm_personel_id: string; ad_soyad: string | null }>(
      db,
      sql`SELECT id::text, crm_personel_id, ad_soyad FROM employees WHERE id = ANY(${uuidler(kisiler.keys())})`,
    ),
    queryRows<{ id: string; ad: string }>(db, sql`SELECT id::text, ad FROM org_units WHERE id = ANY(${uuidler(ekipler.keys())})`),
  ]);
  const kisiAd = new Map(kisiBilgi.map((k) => [k.id, k]));
  const birimAd = new Map(birimBilgi.map((b) => [b.id, b.ad]));

  const ozet = (t: Toplam) => ({
    toplanti_sn: t.toplanti,
    calisma_sn: t.calisma,
    oran: t.calisma ? Math.round((t.toplanti / t.calisma) * 1000) / 1000 : 0,
    haftalik: t.haftalik,
    haftalik_ortalama_sn: t.calisilan.size ? Math.round(t.toplanti / t.calisilan.size) : 0,
  });
  // En yüksek toplantı oranı önce.
  const sirala = <T extends { oran: number; toplanti_sn: number }>(a: T, b: T) => b.oran - a.oran || b.toplanti_sn - a.toplanti_sn;

  return {
    from,
    to,
    haftalar,
    kisiler: [...kisiler.entries()]
      .map(([id, k]) => ({
        employee_id: id,
        crm_personel_id: kisiAd.get(id)?.crm_personel_id ?? "",
        ad_soyad: kisiAd.get(id)?.ad_soyad ?? null,
        birim: birimAd.has(k.birim) ? { id: k.birim, ad: birimAd.get(k.birim)! } : null,
        ...ozet(k),
      }))
      .sort(sirala),
    ekipler: [...ekipler.entries()]
      .map(([id, e]) => ({ id, ad: birimAd.get(id) ?? "", kisi_sayisi: e.kisiler.size, ...ozet(e) }))
      .sort(sirala),
    toplam: { ...ozet(toplam), kisi_sayisi: herkes.size },
  };
}

const METIN = {
  tr: {
    kisiler: "Kişiler", ekipler: "Ekipler", sicil: "Sicil", ad: "Ad soyad", birim: "Birim", ekip: "Ekip", kisi: "Kişi",
    toplanti: "Toplantı (sa)", calisma: "Net çalışma (sa)", oran: "Toplantı oranı (%)", ortalama: "Haftalık ortalama (sa)", hafta: "Hafta",
  },
  en: {
    kisiler: "People", ekipler: "Teams", sicil: "Employee ID", ad: "Name", birim: "Unit", ekip: "Team", kisi: "People",
    toplanti: "Meetings (h)", calisma: "Net work (h)", oran: "Meeting share (%)", ortalama: "Weekly average (h)", hafta: "Week",
  },
} as const;

/** Kişi ya da ekip tablosu: toplamlar, oran, haftalık ortalama ve hafta başına toplantı saati. */
export function meetingLoadSheet(r: MeetingLoadResponse, gorunum: "kisi" | "ekip", dil: Preferences["dil"]): Sayfa {
  const m = METIN[dil];
  const saat = (sn: number) => Math.round((sn / 3600) * 100) / 100;
  const ortak = (t: MeetingLoadResponse["toplam"] | MeetingLoadResponse["ekipler"][number] | MeetingLoadResponse["kisiler"][number]) => [
    saat(t.toplanti_sn), saat(t.calisma_sn), Math.round(t.oran * 1000) / 10, saat(t.haftalik_ortalama_sn), ...t.haftalik.map(saat),
  ];
  const sonu = [m.toplanti, m.calisma, m.oran, m.ortalama, ...r.haftalar.map((h) => `${m.hafta} ${h}`)];
  const bicim: SayiBicimi[] = ["iki", "iki", "bir", "iki", ...r.haftalar.map(() => "iki" as const)];
  if (gorunum === "kisi") {
    return {
      ad: m.kisiler,
      basliklar: [m.sicil, m.ad, m.birim, ...sonu],
      bicimler: [null, null, null, ...bicim],
      satirlar: r.kisiler.map((k) => [k.crm_personel_id, k.ad_soyad, k.birim?.ad ?? null, ...ortak(k)]),
    };
  }
  return {
    ad: m.ekipler,
    basliklar: [m.ekip, m.kisi, ...sonu],
    bicimler: [null, "tam", ...bicim],
    satirlar: r.ekipler.map((e) => [e.ad, e.kisi_sayisi, ...ortak(e)]),
  };
}
