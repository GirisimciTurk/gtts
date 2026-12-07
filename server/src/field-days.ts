/**
 * Saha bildirimi açma ve gerçekleşen saatleri girme: ajan (/agent/field-days) ve CRM (/field-days)
 * aynı kuralları kullanır. Şartname v2 → Saha günleri: bildirim doğrudan yöneticiye gider; başlangıcı
 * geçmiş (bildirimsiz) saha günü gerekçeyle açılır; konum istenmez. Açılış denetim kaydına yazılır.
 *
 * Gerçekleşen saatler: planlanan saha gününde (aynı iş günü) ve planlanan aralığın 3 saat öncesi ile
 * 3 saat sonrası içinde kalır; saha gününden sonra en fazla 7 gün girilebilir. Onaylı bildirimde
 * planlanandan toplam 60 dakikadan fazla taşma bildirimi yeniden onaya (BEKLIYOR) düşürür. Her değişiklik
 * eski ve yeni aralıkla denetim kaydına yazılır.
 */
import { sql } from "drizzle-orm";
import type { FieldDay } from "@gtts/api";
import { queryRows, type Db } from "./db/client.js";
import { enqueueDays } from "./compute/queue.js";
import { addDays, businessDayOf, businessDayWindow } from "./compute/tz.js";
import { HttpError } from "./http-error.js";
import { audit } from "./audit.js";

const FUTURE_TOLERANCE_MS = 5 * 60 * 1000;
const MAX_FIELD_DAY_MS = 24 * 60 * 60 * 1000;
/** Gerçekleşen saatlerin planlanandan en fazla sapabileceği süre (iki yönde). */
const PLAN_TOLERANCE_MS = 3 * 60 * 60 * 1000;
/** Onaylı bildirimde bu süreden fazla taşma yeniden onay ister. */
const REAPPROVAL_EXCESS_MS = 60 * 60 * 1000;
/** Gerçekleşen saatler saha gününden sonra bu kadar gün girilebilir. */
const EDIT_DAYS = 7;

export type FieldDayInput =
  | { islem: "BILDIR"; id: string; baslangic: string; bitis: string; crm_musteri_id?: string; not_metni?: string }
  | { islem: "GERCEKLESEN"; id: string; baslangic: string; bitis: string };

interface FieldRow {
  id: string;
  p_bas: Date;
  p_bit: Date;
  g_bas: Date | null;
  g_bit: Date | null;
  crm_musteri_id: string | null;
  not_metni: string | null;
  durum: FieldDay["durum"];
  sonradan: boolean;
}

export const fieldSelect = sql`SELECT id, lower(planlanan) AS p_bas, upper(planlanan) AS p_bit,
  lower(gerceklesen) AS g_bas, upper(gerceklesen) AS g_bit, crm_musteri_id, not_metni, durum, sonradan FROM field_days`;

const iso = (d: Date) => d.toISOString();

export const toField = (r: FieldRow): FieldDay => ({
  id: r.id,
  planlanan: { baslangic: iso(r.p_bas), bitis: iso(r.p_bit) },
  gerceklesen: r.g_bas && r.g_bit ? { baslangic: iso(r.g_bas), bitis: iso(r.g_bit) } : null,
  crm_musteri_id: r.crm_musteri_id,
  not_metni: r.not_metni,
  durum: r.durum,
  sonradan: r.sonradan,
});

/** Çalışanın son 30 gün ve sonrasındaki saha bildirimleri. */
export async function listOwnFieldDays(db: Db, employeeId: string): Promise<FieldDay[]> {
  const rows = await queryRows<FieldRow>(
    db,
    sql`${fieldSelect} WHERE employee_id = ${employeeId} AND upper(planlanan) > now() - interval '30 days'
        ORDER BY lower(planlanan) DESC`,
  );
  return rows.map(toField);
}

/** Bildirim açar (created: yeni kayıt) ya da gerçekleşen saatleri yazar. */
export async function submitFieldDay(db: Db, me: string, body: FieldDayInput): Promise<{ created: boolean; field: FieldDay }> {
  const baslangic = new Date(body.baslangic);
  const bitis = new Date(body.bitis);
  if (bitis <= baslangic) throw new HttpError(400, "Bitiş başlangıçtan sonra olmalı");
  if (bitis.getTime() - baslangic.getTime() > MAX_FIELD_DAY_MS) throw new HttpError(400, "Saha aralığı 24 saatten uzun olamaz");
  const range = sql`tstzrange(${baslangic.toISOString()}, ${bitis.toISOString()})`;

  if (body.islem === "BILDIR") {
    const sonradan = baslangic < new Date();
    if (sonradan && !body.not_metni?.trim()) throw new HttpError(400, "Başlamış ya da geçmiş saha günü için gerekçe yazılmalı");
    const [overlap] = await queryRows<{ id: string }>(
      db,
      sql`SELECT id FROM field_days WHERE employee_id = ${me} AND id <> ${body.id}
          AND durum IN ('BEKLIYOR','ONAYLANDI') AND planlanan && ${range}`,
    );
    if (overlap) throw new HttpError(409, "Bu aralıkla çakışan bir saha bildirimi var");
    const created = await db.transaction(async (tx) => {
      const res = await tx.execute(sql`
        INSERT INTO field_days (id, employee_id, planlanan, crm_musteri_id, not_metni, durum, sonradan)
        VALUES (${body.id}, ${me}, ${range}, ${body.crm_musteri_id ?? null}, ${body.not_metni ?? null}, 'BEKLIYOR', ${sonradan})
        ON CONFLICT (id) DO NOTHING`);
      if (res.rowCount) await audit(tx, me, "SAHA_TALEP", `field_day:${body.id}`, { baslangic: body.baslangic, bitis: body.bitis, sonradan });
      return !!res.rowCount;
    });
    const [row] = await queryRows<FieldRow>(db, sql`${fieldSelect} WHERE id = ${body.id} AND employee_id = ${me}`);
    if (!row) throw new HttpError(409, "Kayıt gönderilemedi; pencere kapatılıp yeniden açıldıktan sonra tekrar gönderilebilir");
    return { created, field: toField(row) };
  }

  const now = new Date();
  if (bitis.getTime() > now.getTime() + FUTURE_TOLERANCE_MS) throw new HttpError(400, "Gerçekleşen saatler gelecekte olamaz");
  const updated = await db.transaction(async (tx) => {
    const { rows } = await tx.execute<{ p_bas: string; p_bit: string; g_bas: string | null; g_bit: string | null; durum: string; saat_dilimi: string }>(sql`
      SELECT lower(f.planlanan) AS p_bas, upper(f.planlanan) AS p_bit, lower(f.gerceklesen) AS g_bas, upper(f.gerceklesen) AS g_bit,
             f.durum, e.saat_dilimi
      FROM field_days f JOIN employees e ON e.id = f.employee_id
      WHERE f.id = ${body.id} AND f.employee_id = ${me} AND f.durum IN ('BEKLIYOR','ONAYLANDI')
      FOR UPDATE OF f`);
    const f = rows[0];
    if (!f) return false;
    const pBas = new Date(f.p_bas);
    const pBit = new Date(f.p_bit);
    const tz = f.saat_dilimi;
    // Gerçekleşen saatler planlanan saha gününde ve onun ±3 saati içinde kalır; başka güne taşınamaz.
    const gun = businessDayOf(pBas, tz);
    const gunSonu = businessDayWindow(gun, tz).bitis;
    if (businessDayOf(baslangic, tz) !== gun || bitis > (pBit > gunSonu ? pBit : gunSonu)) {
      throw new HttpError(400, "Gerçekleşen saatler planlanan saha günüyle aynı iş gününde olmalı");
    }
    if (baslangic.getTime() < pBas.getTime() - PLAN_TOLERANCE_MS || bitis.getTime() > pBit.getTime() + PLAN_TOLERANCE_MS) {
      throw new HttpError(400, "Gerçekleşen saatler planlanandan en fazla 3 saat önce başlayıp 3 saat sonra bitebilir");
    }
    if (businessDayOf(now, tz) > addDays(gun, EDIT_DAYS)) {
      throw new HttpError(409, "Gerçekleşen saatler saha gününden sonra en fazla 7 gün içinde girilebilir");
    }
    const onceki = f.g_bas && f.g_bit ? { baslangic: new Date(f.g_bas), bitis: new Date(f.g_bit) } : null;
    if (onceki && onceki.baslangic.getTime() === baslangic.getTime() && onceki.bitis.getTime() === bitis.getTime()) return true;
    // Onaylı bildirimde planlanandan toplam 60 dakikadan fazla taşma yeniden onaya düşer.
    const tasma = Math.max(0, pBas.getTime() - baslangic.getTime()) + Math.max(0, bitis.getTime() - pBit.getTime());
    const yeniden = f.durum === "ONAYLANDI" && tasma > REAPPROVAL_EXCESS_MS;
    await tx.execute(sql`
      UPDATE field_days SET gerceklesen = ${range}
        ${yeniden ? sql`, durum = 'BEKLIYOR', onaylayan = NULL, karar_zamani = NULL, karar_gerekcesi = NULL` : sql``}
      WHERE id = ${body.id}`);
    const aralik = (a: { baslangic: Date; bitis: Date }) => ({ baslangic: a.baslangic.toISOString(), bitis: a.bitis.toISOString() });
    await audit(tx, me, "SAHA_GERCEKLESEN", `field_day:${body.id}`, {
      onceki: onceki ? aralik(onceki) : null,
      yeni: aralik({ baslangic, bitis }),
      durum: yeniden ? "BEKLIYOR" : f.durum,
      ...(yeniden ? { onceki_durum: f.durum, tasma_dk: Math.round(tasma / 60_000) } : {}),
    });
    // Onaylı saha hesaba girer: eski (gerçekleşen ya da planlanan) ve yeni aralığın günleri yeniden hesaplanır.
    if (f.durum === "ONAYLANDI") {
      const eski = onceki ?? { baslangic: pBas, bitis: pBit };
      await enqueueDays(tx, me, [eski.baslangic, new Date(eski.bitis.getTime() - 1), baslangic, new Date(bitis.getTime() - 1)]);
    }
    return true;
  });
  if (!updated) throw new HttpError(404, "Açık ya da onaylı bir saha bildirimi bulunamadı");
  const [row] = await queryRows<FieldRow>(db, sql`${fieldSelect} WHERE id = ${body.id}`);
  return { created: false, field: toField(row!) };
}
