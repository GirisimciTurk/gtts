/** Ajan uçlarının ortak parçaları: görev satırları ve mola penceresi seçimlerinin eşlemesi. */
import { sql } from "drizzle-orm";
import type { AgentTask } from "@gtts/api";

/** Mola penceresi / akşam raporu seçimi → classifications (kategori, alt tür). */
export const CLASSIFY_MAP = {
  MOLA: { kategori: "MOLA", altTur: null },
  TOPLANTI: { kategori: "TOPLANTI", altTur: null },
  TELEFON: { kategori: "DIGER", altTur: "TELEFON" },
  BILGISAYAR_DISI: { kategori: "DIGER", altTur: "BILGISAYAR_DISI" },
  DIGER: { kategori: "DIGER", altTur: "DIGER" },
} as const;

export interface TaskRow {
  id: string;
  baslik: string;
  proje_id: string | null;
  crm_musteri_id: string | null;
  is_turu: AgentTask["is_turu"];
  olusturan_id: string;
  atanan_id: string;
  olusturma_zamani: Date;
  ad_soyad: string | null;
}

export function toTask(t: TaskRow): AgentTask {
  const atandi = t.olusturan_id !== t.atanan_id;
  return {
    id: t.id,
    baslik: t.baslik,
    proje_id: t.proje_id,
    crm_musteri_id: t.crm_musteri_id,
    is_turu: t.is_turu,
    atandi,
    kendi: !atandi,
    atayan: atandi ? { employee_id: t.olusturan_id, ad_soyad: t.ad_soyad } : null,
    olusturma_zamani: t.olusturma_zamani.toISOString(),
  };
}

export const taskQuery = (where: ReturnType<typeof sql>) => sql`
  SELECT t.id, t.baslik, t.proje_id, t.crm_musteri_id, t.is_turu, t.olusturan_id, t.atanan_id, t.olusturma_zamani, e.ad_soyad
  FROM tasks t LEFT JOIN employees e ON e.id = t.olusturan_id
  WHERE ${where}`;
