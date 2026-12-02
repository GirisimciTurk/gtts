/** Dış sistem raporları: istemci kapsamı, rapor üretimi ve tablo biçimi (çekme ve zamanlanmış gönderim ortak). */
import type { ExtReportQuery, ExtReportResponse, ExtReportType } from "@gtts/api";
import type { Db } from "../db/client.js";
import type { ApiClientAuth } from "../auth/api-client.js";
import { HttpError } from "../http-error.js";
import { checkRange, subtree, subtrees, timeBy, timeBySheet } from "./time-by.js";
import { meetingLoad, meetingLoadSheet } from "./meeting-load.js";
import { leaveReport, leaveSheet, workHours, workHoursSheet } from "./attendance.js";
import type { Sayfa } from "./xlsx.js";

/** İstemcinin görebileceği birimler; `birim` verilmişse (kapsamda olmalı) onun alt ağacı. */
export async function clientScope(db: Db, c: Pick<ApiClientAuth, "birimler">, birim: string | undefined): Promise<string[]> {
  const kapsam = await subtrees(db, c.birimler);
  if (!birim) return kapsam;
  if (!kapsam.includes(birim)) throw new HttpError(403, "Bu birim istemcinin birimleri arasında değil");
  return subtree(db, birim);
}

/** Bir dış rapor (çekme ve zamanlanmış gönderim ortak). */
export async function extReport(
  db: Db, c: Pick<ApiClientAuth, "birimler" | "kisiBazinda">, tur: ExtReportType, q: Pick<ExtReportQuery, "from" | "to" | "birim" | "boyut">,
): Promise<ExtReportResponse> {
  checkRange(q.from, q.to);
  const kapsam = await clientScope(db, c, q.birim);
  const kisi = c.kisiBazinda;
  switch (tur) {
    case "mesai":
      return { tur, kisi_bazinda: kisi, veri: await workHours(db, q.from, q.to, kapsam, kisi) };
    case "izin":
      return { tur, kisi_bazinda: kisi, veri: await leaveReport(db, q.from, q.to, kapsam, kisi) };
    case "zaman":
      return { tur, kisi_bazinda: kisi, veri: await timeBy(db, { boyut: q.boyut, from: q.from, to: q.to }, kapsam) };
    case "toplanti": {
      const veri = await meetingLoad(db, q.from, q.to, kapsam);
      return { tur, kisi_bazinda: kisi, veri: kisi ? veri : { ...veri, kisiler: [] } };
    }
  }
}

/** Raporun tablo biçimi (CSV). */
export function extSheet(r: ExtReportResponse, dil: "tr" | "en"): Sayfa {
  switch (r.tur) {
    case "mesai":
      return workHoursSheet(r.veri, dil);
    case "izin":
      return leaveSheet(r.veri, dil);
    case "zaman":
      return timeBySheet(r.veri, dil);
    case "toplanti":
      return meetingLoadSheet(r.veri, r.kisi_bazinda ? "kisi" : "ekip", dil);
  }
}

