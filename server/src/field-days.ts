/**
 * Saha bildirimi açma ve gerçekleşen saatleri girme: ajan (/agent/field-days) ve CRM (/field-days)
 * aynı kuralları kullanır. Şartname v2 → Saha günleri: bildirim doğrudan yöneticiye gider; başlangıcı
 * geçmiş (bildirimsiz) saha günü gerekçeyle açılır; konum istenmez. Açılış denetim kaydına yazılır.
 */
import { sql } from "drizzle-orm";
import type { FieldDay } from "@gtts/api";
import { queryRows, type Db } from "./db/client.js";
import { enqueueDays } from "./compute/queue.js";
import { HttpError } from "./http-error.js";
import { audit } from "./audit.js";

const FUTURE_TOLERANCE_MS = 5 * 60 * 1000;
const MAX_FIELD_DAY_MS = 24 * 60 * 60 * 1000;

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
    if (!row) throw new HttpError(409, "Bu kimlik başka bir kayıtta kullanılmış");
    return { created, field: toField(row) };
  }

  if (bitis.getTime() > Date.now() + FUTURE_TOLERANCE_MS) throw new HttpError(400, "Gerçekleşen saatler gelecekte olamaz");
  const updated = await db.transaction(async (tx) => {
    const res = await tx.execute(sql`
      UPDATE field_days SET gerceklesen = ${range}
      WHERE id = ${body.id} AND employee_id = ${me} AND durum IN ('BEKLIYOR','ONAYLANDI')
      RETURNING durum`);
    const row = res.rows[0] as { durum: string } | undefined;
    if (row?.durum === "ONAYLANDI") await enqueueDays(tx, me, [baslangic, new Date(bitis.getTime() - 1)]);
    return !!row;
  });
  if (!updated) throw new HttpError(404, "Açık ya da onaylı bir saha bildirimi bulunamadı");
  const [row] = await queryRows<FieldRow>(db, sql`${fieldSelect} WHERE id = ${body.id}`);
  return { created: false, field: toField(row!) };
}
