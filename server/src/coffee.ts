/**
 * Kahve Ruleti eşleştirmesi (SynergyHub 7. aşama, 0053_kahve_demo_day.sql). Günlük iş her tıkta çağırır; haftanın
 * (İstanbul takvimi) eşleşmesi henüz yapılmadıysa katılan etkin kişileri gruplara ayırır ve bildirir.
 */
import { randomInt } from "node:crypto";
import { sql } from "drizzle-orm";
import { KAHVE_EK_GUN, KAHVE_SAAT_DILIMI, KAHVE_TEKRAR_HAFTA } from "@gtts/api";
import { rowsOf, type Db, type Exec } from "./db/client.js";
import { loadPreferences } from "./preferences.js";
import { awardSystemKupa } from "./routes/recognitions.js";

/**
 * Altın Çakışma Penceresi (İstanbul saatiyle; panelde tools/deneme-panel/src/sehirler.ts CAKISMA). Dört şehrin
 * aynı anda çevrimiçi olduğu aralık; serbest uzman için gönüllü iletişim aralığıdır.
 */
export const CAKISMA = { baslangic: "16:30", bitis: "19:30" } as const;

export interface Katilimci {
  id: string;
  sehir: string | null;
  saat_dilimi: string;
}

const cift = (a: string, b: string) => (a < b ? `${a}|${b}` : `${b}|${a}`);

/**
 * Katılımcıları ikililere ayırır (tek sayıda bir grup üçlü olur; tek kişi eşleşmez). Öncelik: farklı şehir, son
 * haftaların eşi olmamak, farklı saat dilimi. Rastgele karıştırılır, açgözlü eşlenir, sonra eş değiştirmeyle
 * iyileştirilir. `yakin`: son haftaların eşleri ("a|b", küçük kimlik önce).
 */
export function eslestir(kisiler: readonly Katilimci[], yakin: ReadonlySet<string>, rastgele: (n: number) => number = randomInt): Katilimci[][] {
  const k = [...kisiler];
  for (let i = k.length - 1; i > 0; i--) {
    const j = rastgele(i + 1);
    [k[i], k[j]] = [k[j]!, k[i]!];
  }
  const puan = (a: Katilimci, b: Katilimci) =>
    (a.sehir !== b.sehir ? 8 : 0) + (yakin.has(cift(a.id, b.id)) ? 0 : 4) + (a.saat_dilimi !== b.saat_dilimi ? 2 : 0);

  const ciftler: [Katilimci, Katilimci][] = [];
  const kalan = [...k];
  while (kalan.length >= 2) {
    const a = kalan.shift()!;
    let en = 0;
    for (let i = 1; i < kalan.length; i++) if (puan(a, kalan[i]!) > puan(a, kalan[en]!)) en = i;
    ciftler.push([a, kalan.splice(en, 1)[0]!]);
  }
  // Eş değiştirme: iki çiftin eşlerini değiştirmek toplamı artırıyorsa değiştir.
  for (let tur = 0, degisti = true; degisti && tur < 20; tur++) {
    degisti = false;
    for (let i = 0; i < ciftler.length; i++) {
      for (let j = i + 1; j < ciftler.length; j++) {
        const [a, b] = ciftler[i]!;
        const [c, d] = ciftler[j]!;
        const simdi = puan(a, b) + puan(c, d);
        if (puan(a, d) + puan(c, b) > simdi) {
          ciftler[i] = [a, d];
          ciftler[j] = [c, b];
          degisti = true;
        } else if (puan(a, c) + puan(b, d) > simdi) {
          ciftler[i] = [a, c];
          ciftler[j] = [b, d];
          degisti = true;
        }
      }
    }
  }
  const gruplar: Katilimci[][] = ciftler.map((c) => [...c]);
  const tek = kalan[0];
  if (tek && gruplar.length) {
    let en = 0;
    const toplam = (g: Katilimci[]) => g.reduce((t, x) => t + puan(tek, x), 0);
    for (let i = 1; i < gruplar.length; i++) if (toplam(gruplar[i]!) > toplam(gruplar[en]!)) en = i;
    gruplar[en]!.push(tek);
  }
  return gruplar;
}

/** İstanbul saatindeki "HH:MM"nin o gün verilen saat dilimindeki yazımı (İstanbul sürekli UTC+3). */
function yerelSaat(gun: string, saat: string, saatDilimi: string): string {
  return new Intl.DateTimeFormat("tr-TR", { timeZone: saatDilimi, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(
    new Date(`${gun}T${saat}:00+03:00`),
  );
}

/**
 * Haftanın eşleşmesi: yapılmadıysa yapar, grupları bildirir. Yapıldıysa null; yapıldıysa hafta ve grup sayısı.
 * Aynı anda iki çalıştırma olursa haftanın satırını yazabilen yapar.
 */
export async function matchCoffee(db: Db, now: Date): Promise<{ hafta: string; grup: number } | null> {
  const n = now.toISOString();
  const sonuc = await db.transaction(async (tx) => {
    const [{ hafta }] = (await tx.execute(sql`
      SELECT date_trunc('week', ${n}::timestamptz AT TIME ZONE ${KAHVE_SAAT_DILIMI})::date::text AS hafta`)).rows as [{ hafta: string }];
    if ((await tx.execute(sql`SELECT 1 FROM coffee_rounds WHERE hafta = ${hafta}::date`)).rows.length) return null;
    const kisiler = (await tx.execute(sql`
      SELECT e.id, e.sehir, e.saat_dilimi FROM coffee_optins o JOIN employees e ON e.id = o.employee_id
      WHERE e.aktif AND e.imha_zamani IS NULL
        -- Bu hafta içinde ayrılacak olan eşleşmez: ayrılınca eşi görüşmeyi tamamlayamaz.
        AND (e.ayrilis IS NULL OR e.ayrilis > ${hafta}::date + 6)
      ORDER BY e.id`)).rows as unknown as Katilimci[];
    const yeni = await tx.execute(sql`
      INSERT INTO coffee_rounds (hafta, katilimci) VALUES (${hafta}::date, ${kisiler.length}) ON CONFLICT DO NOTHING RETURNING 1`);
    if (!yeni.rows.length) return null;
    const yakin = new Set(
      ((await tx.execute(sql`
        SELECT a.employee_id AS a, b.employee_id AS b FROM coffee_members a
        JOIN coffee_members b ON b.match_id = a.match_id AND b.employee_id > a.employee_id
        WHERE a.hafta >= ${hafta}::date - ${7 * KAHVE_TEKRAR_HAFTA}::int`)).rows as { a: string; b: string }[]).map((r) => cift(r.a, r.b)),
    );
    const gruplar = eslestir(kisiler, yakin);
    for (const g of gruplar) {
      const [{ id }] = (await tx.execute(sql`INSERT INTO coffee_matches (hafta) VALUES (${hafta}::date) RETURNING id`)).rows as [{ id: string }];
      for (const u of g) {
        await tx.execute(sql`INSERT INTO coffee_members (match_id, hafta, employee_id) VALUES (${id}, ${hafta}::date, ${u.id})`);
      }
    }
    // Bildirimler eşleşmeyle aynı işlemde: yarıda kalan bir çalıştırma bildirimsiz eşleşme bırakmasın.
    await notifyGroups(tx, hafta, gruplar);
    return { hafta, gruplar };
  });
  if (!sonuc) return null;
  return { hafta: sonuc.hafta, grup: sonuc.gruplar.length };
}

async function notifyGroups(db: Exec, hafta: string, gruplar: Katilimci[][]) {
  const ids = gruplar.flat().map((k) => k.id);
  if (!ids.length) return;
  const adlar = new Map(
    (await rowsOf<{ id: string; ad_soyad: string | null; crm_personel_id: string }>(db, sql`
      SELECT id, ad_soyad, crm_personel_id FROM employees WHERE id = ANY(${sql.param(ids)}::uuid[])`)).map((r) => [r.id, r.ad_soyad ?? r.crm_personel_id]),
  );
  const tercih = await loadPreferences(db, ids);
  // Pencere çarşamba gününe göre yazılır (yaz saati geçişi hafta içinde olsa da çoğu güne uyar).
  const gun = new Date(Date.parse(`${hafta}T00:00:00Z`) + 2 * 86_400_000).toISOString().slice(0, 10);
  for (const g of gruplar) {
    for (const u of g) {
      const en = tercih.get(u.id)?.dil === "en";
      const esler = g.filter((x) => x.id !== u.id).map((x) => `${adlar.get(x.id)}${x.sehir ? ` (${x.sehir})` : ""}`).join(", ");
      const pencere = `${yerelSaat(gun, CAKISMA.baslangic, u.saat_dilimi)}–${yerelSaat(gun, CAKISMA.bitis, u.saat_dilimi)}`;
      const baslik = en
        ? g.length > 2 ? `Your coffee group this week: ${esler}` : `Your coffee match this week: ${esler}`
        : g.length > 2 ? `Bu haftanın kahve grubun: ${esler}` : `Bu haftanın kahve eşin: ${esler}`;
      const govde = en
        ? `Have a 15-minute get-to-know chat; the Golden Overlap Window is ${pencere} your time. When you have met, tap "We met" on the Coffee Roulette screen; once everyone does, each of you gets a +10 Synergy Cup.`
        : `15 dakikalık bir tanışma sohbeti yapın; Altın Çakışma Penceresi senin saatinle ${pencere}. Görüşünce Kahve Ruleti ekranında "Görüştük" de; herkes deyince her birinize +10 Sinerji Kupası.`;
      await db.execute(sql`
        INSERT INTO notifications (alici_id, tur, anahtar, baslik, govde, baglanti)
        VALUES (${u.id}, 'KAHVE', ${`kahve:${hafta}`}, ${baslik.slice(0, 200)}, ${govde.slice(0, 1000)}, ${JSON.stringify({ ekran: "kahve" })}::jsonb)
        ON CONFLICT (alici_id, anahtar) DO NOTHING`);
    }
  }
}

/** Kupa akışı herkese açık: mesaj kimin kimle eşleştiğini söylemez (eşleşmeleri yalnızca eşler görür). */
export const SINERJI_MESAJI = "Kahve Ruleti: yeni bir iş arkadaşınla tanıştın";

/**
 * Eşleşme tamamlandı mı: grubun etkin herkesi görüştük dedi ve en az iki kişi dedi. Tamamlandıysa görüştük diyen
 * her birine Sinerji Kupası verir ve onların kimliklerini döndürür; değilse boş liste. Eşleşme satırı kilitli olmalı.
 */
export async function completeMatch(tx: Exec, id: string, simdi: Date): Promise<string[]> {
  const uyeler = await rowsOf<{ employee_id: string; gorustu: boolean; aktif: boolean }>(tx, sql`
    SELECT u.employee_id, u.gorustuk IS NOT NULL AS gorustu, e.aktif
    FROM coffee_members u JOIN employees e ON e.id = u.employee_id WHERE u.match_id = ${id}`);
  const gorusen = uyeler.filter((u) => u.gorustu);
  if (gorusen.length < 2 || uyeler.some((u) => u.aktif && !u.gorustu)) return [];
  const tamam = await tx.execute(sql`
    UPDATE coffee_matches SET tamamlanma = ${simdi.toISOString()}::timestamptz WHERE id = ${id} AND tamamlanma IS NULL RETURNING 1`);
  if (!tamam.rows.length) return [];
  for (const u of gorusen) {
    await awardSystemKupa(tx, { alan_id: u.employee_id, kupa: "SINERJI", mesaj: SINERJI_MESAJI, kaynak: `kahve:${id}` });
  }
  return gorusen.map((u) => u.employee_id);
}

/**
 * Süresi geçmemiş açık eşleşmelerden, görüşmeyen tek kişi ayrıldığı için tamamlanmış sayılması gerekenleri tamamlar
 * (görüştük diyenler düğmeye bir daha basamaz). Tamamlanan eşleşme sayısını döndürür.
 */
export async function sweepCoffee(db: Db, now: Date): Promise<number> {
  const adaylar = await rowsOf<{ id: string }>(db, sql`
    SELECT m.id FROM coffee_matches m
    WHERE m.tamamlanma IS NULL
      AND ${now.toISOString()}::timestamptz < (m.hafta::timestamp + make_interval(days => ${7 + KAHVE_EK_GUN}::int)) AT TIME ZONE ${KAHVE_SAAT_DILIMI}
      AND NOT EXISTS (SELECT 1 FROM coffee_members u JOIN employees e ON e.id = u.employee_id
                      WHERE u.match_id = m.id AND e.aktif AND u.gorustuk IS NULL)
      AND (SELECT count(*) FROM coffee_members u WHERE u.match_id = m.id AND u.gorustuk IS NOT NULL) >= 2`);
  let n = 0;
  for (const { id } of adaylar) {
    const tamam = await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT 1 FROM coffee_matches WHERE id = ${id} FOR UPDATE`);
      return completeMatch(tx, id, now);
    });
    if (tamam.length) n++;
  }
  return n;
}
