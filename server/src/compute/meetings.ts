/**
 * Toplantı kayıtlarının ortak kuralları. Şartname v2 → Toplantılar → Ajandan kayıt.
 *
 * Ajandan başlatılan toplantı "Toplantı bitti" denene kadar açıktır (calendar_events.bitis NULL).
 * Bitirilmezse başlangıçtan 2 saat sonra bitmiş sayılır (karar: 1 Aralık 2026); çalışan akşam
 * raporunda düzeltebilir. Bütün sorgular bitişi bu ifadeyle okur.
 */
import { sql } from "drizzle-orm";

export const OPEN_MEETING_MAX_MS = 2 * 60 * 60 * 1000;

/** calendar_events için etkin bitiş: bitis ya da başlangıç + 2 saat. */
export const meetingEnd = sql.raw(`coalesce(bitis, baslangic + interval '${OPEN_MEETING_MAX_MS / 1000} seconds')`);
