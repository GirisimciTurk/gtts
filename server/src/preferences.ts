/**
 * Çalışanın görüntüleme tercihleri (dil, bölge biçimi, saat sistemi, para birimi, haftanın ilk günü).
 * Kayıt yoksa ülkeden türetilir. Ajan penceresi ve sunucunun ürettiği metinler (toplantı bildirimleri)
 * kullanır; hesaplama kullanmaz (iş günü ve tatiller CRM'deki ülke ve saat dilimine bağlıdır).
 */
import { sql } from "drizzle-orm";
import type { Preferences } from "@gtts/api";
import { queryRows, type Db } from "./db/client.js";

const BY_COUNTRY: Record<string, Preferences> = {
  TR: { dil: "tr", bolge: "tr-TR", saat_sistemi: 24, para_birimi: "TRY", hafta_baslangici: 1 },
  US: { dil: "en", bolge: "en-US", saat_sistemi: 12, para_birimi: "USD", hafta_baslangici: 0 },
  GB: { dil: "en", bolge: "en-GB", saat_sistemi: 24, para_birimi: "GBP", hafta_baslangici: 1 },
  DE: { dil: "en", bolge: "de-DE", saat_sistemi: 24, para_birimi: "EUR", hafta_baslangici: 1 },
  FR: { dil: "en", bolge: "fr-FR", saat_sistemi: 24, para_birimi: "EUR", hafta_baslangici: 1 },
  NL: { dil: "en", bolge: "nl-NL", saat_sistemi: 24, para_birimi: "EUR", hafta_baslangici: 1 },
  ES: { dil: "en", bolge: "es-ES", saat_sistemi: 24, para_birimi: "EUR", hafta_baslangici: 1 },
  CH: { dil: "en", bolge: "de-DE", saat_sistemi: 24, para_birimi: "CHF", hafta_baslangici: 1 },
};
const FALLBACK: Preferences = { dil: "en", bolge: "en-GB", saat_sistemi: 24, para_birimi: "EUR", hafta_baslangici: 1 };

export const defaultPreferences = (ulke: string): Preferences => BY_COUNTRY[ulke.toUpperCase()] ?? FALLBACK;

/** Çalışanların tercihleri (kaydı olmayanlar için ülke varsayılanı). */
export async function loadPreferences(db: Db, ids: string[]): Promise<Map<string, Preferences & { kayitli: boolean }>> {
  if (ids.length === 0) return new Map();
  const rows = await queryRows<{
    id: string;
    ulke: string;
    dil: Preferences["dil"] | null;
    bolge: Preferences["bolge"] | null;
    saat_sistemi: 12 | 24 | null;
    para_birimi: Preferences["para_birimi"] | null;
    hafta_baslangici: 0 | 1 | null;
  }>(
    db,
    sql`SELECT e.id, e.ulke, p.dil, p.bolge, p.saat_sistemi, p.para_birimi, p.hafta_baslangici
        FROM employees e LEFT JOIN employee_preferences p ON p.employee_id = e.id
        WHERE e.id = ANY(${sql.param(ids)}::uuid[])`,
  );
  return new Map(
    rows.map((r) => [
      r.id,
      r.dil
        ? { dil: r.dil, bolge: r.bolge!, saat_sistemi: r.saat_sistemi!, para_birimi: r.para_birimi!, hafta_baslangici: r.hafta_baslangici!, kayitli: true }
        : { ...defaultPreferences(r.ulke), kayitli: false },
    ]),
  );
}
