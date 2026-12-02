/**
 * Düzeltme talebi açma: CRM (POST /corrections) ve ajan (POST /agent/corrections, yalnızca MESAI)
 * aynı kuralları kullanır. Eski değer talep anındaki kayıttan sunucuda doldurulur; talep yöneticiye
 * gider, onaylanınca ayrı kayıt olarak eklenir (ham veri değişmez).
 */
import { sql } from "drizzle-orm";
import type { CorrectionChange } from "@gtts/api";
import { queryRows, type Db } from "./db/client.js";
import { HttpError } from "./http-error.js";
import { audit } from "./audit.js";
import { businessDayWindow } from "./compute/tz.js";
import { loadEmployee } from "./compute/recompute.js";
import { currentDay } from "./routes/me.js";

/** Gerçekleşen saat için saat farkı payı. */
const FUTURE_TOLERANCE_MS = 5 * 60 * 1000;
const MAX_FIELD_MS = 24 * 60 * 60 * 1000;

export interface CorrectionRow {
  id: string;
  employee_id: string;
  crm_personel_id: string;
  ad_soyad: string | null;
  is_gunu: string;
  tur: CorrectionChange["tur"];
  eski_deger: unknown;
  yeni_deger: CorrectionChange;
  gerekce: string;
  durum: "BEKLIYOR" | "ONAYLANDI" | "REDDEDILDI";
  talep_zamani: Date;
  karar_zamani: Date | null;
  karar_gerekcesi: string | null;
}

export const correctionSelect = sql`
  SELECT c.id, c.employee_id, e.crm_personel_id, e.ad_soyad, c.is_gunu::text AS is_gunu, c.tur, c.eski_deger, c.yeni_deger,
         c.gerekce, c.durum, c.talep_zamani, c.karar_zamani, c.karar_gerekcesi
  FROM corrections c JOIN employees e ON e.id = c.employee_id`;

export const toCorrection = (r: CorrectionRow, karar_verebilir: boolean) => ({
  id: r.id,
  calisan: { employee_id: r.employee_id, crm_personel_id: r.crm_personel_id, ad_soyad: r.ad_soyad },
  tarih: r.is_gunu,
  tur: r.tur,
  eski_deger: r.eski_deger,
  yeni_deger: r.yeni_deger,
  gerekce: r.gerekce,
  durum: r.durum,
  talep_zamani: r.talep_zamani.toISOString(),
  karar_zamani: r.karar_zamani?.toISOString() ?? null,
  karar_gerekcesi: r.karar_gerekcesi,
  karar_verebilir,
});

/** Çalışanın kendi günü için düzeltme talebi açar; talebin kimliğini döner. */
export async function createCorrection(
  db: Db,
  employeeId: string,
  req: { tarih: string; degisiklik: CorrectionChange; gerekce: string },
): Promise<string> {
  const { tarih, degisiklik: d, gerekce } = req;
  const emp = await loadEmployee(db, employeeId);
  if (!emp) throw new HttpError(404, "Çalışan bulunamadı");
  const window = businessDayWindow(tarih, emp.saatDilimi);
  const now = Date.now();
  const inDay = (t: Date) => t >= window.baslangic && t <= window.bitis;
  const past = (t: Date) => t.getTime() <= now + FUTURE_TOLERANCE_MS;
  if (window.baslangic.getTime() > now) throw new HttpError(400, "Gelecekteki bir gün düzeltilemez");

  let eski: unknown;
  if (d.tur === "MESAI") {
    const times = [d.gelis, d.cikis].filter((t): t is string => t !== null).map((t) => new Date(t));
    if (!times.every((t) => inDay(t) && past(t))) throw new HttpError(400, "Geliş ve çıkış o iş gününün içinde ve geçmişte olmalı");
    if (d.gelis && d.cikis && new Date(d.cikis) <= new Date(d.gelis)) throw new HttpError(400, "Çıkış gelişten sonra olmalı");
    const { ozet } = await currentDay(db, emp, tarih, new Date(now));
    eski = { gelis: ozet.gelis, cikis: ozet.cikis, tahmini_cikis: ozet.tahmini_cikis };
  } else {
    const a = { baslangic: new Date(d.aralik.baslangic), bitis: new Date(d.aralik.bitis) };
    if (a.bitis <= a.baslangic) throw new HttpError(400, "Bitiş başlangıçtan sonra olmalı");
    if (!inDay(a.baslangic) || !inDay(a.bitis) || !past(a.bitis)) throw new HttpError(400, "Aralık o iş gününün içinde ve geçmişte olmalı");
    if (d.tur === "GOREV") {
      const [t] = await queryRows<{ id: string }>(db, sql`SELECT id FROM tasks WHERE id = ${d.task_id} AND atanan_id = ${employeeId}`);
      if (!t) throw new HttpError(400, "Görev bulunamadı ya da sana atanmamış");
    }
    if (d.tur === "SAHA") {
      if (a.bitis.getTime() - a.baslangic.getTime() > MAX_FIELD_MS) throw new HttpError(400, "Saha aralığı 24 saatten uzun olamaz");
      const [overlap] = await queryRows<{ id: string }>(
        db,
        sql`SELECT id FROM field_days WHERE employee_id = ${employeeId} AND durum IN ('BEKLIYOR','ONAYLANDI')
            AND coalesce(gerceklesen, planlanan) && tstzrange(${d.aralik.baslangic}, ${d.aralik.bitis})`,
      );
      if (overlap) throw new HttpError(409, "Bu aralıkla çakışan bir saha bildirimi var");
    }
    // Benim günüm'de görülen çizelge: kapanmamış günde canlı hesaplanır (time_entries henüz yazılmadı).
    const { zaman_cizelgesi } = await currentDay(db, emp, tarih, new Date(now));
    eski = {
      zaman_cizelgesi: zaman_cizelgesi
        .filter((e) => new Date(e.baslangic) < a.bitis && new Date(e.bitis) > a.baslangic)
        .map((e) => ({ baslangic: e.baslangic, bitis: e.bitis, kategori: e.kategori, task_id: e.task_id })),
    };
  }

  const id = await db.transaction(async (tx) => {
    const res = await tx.execute(sql`
      INSERT INTO corrections (id, employee_id, is_gunu, talep_eden, eski_deger, yeni_deger, gerekce, durum, tur)
      VALUES (gen_random_uuid(), ${employeeId}, ${tarih}::date, ${employeeId}, ${JSON.stringify(eski)}::jsonb,
              ${JSON.stringify(d)}::jsonb, ${gerekce}, 'BEKLIYOR', ${d.tur})
      RETURNING id`);
    const id = (res.rows[0] as { id: string }).id;
    await audit(tx, employeeId, "DUZELTME_TALEP", `correction:${id}`, { tarih, tur: d.tur });
    return id;
  });
  return id;
}
