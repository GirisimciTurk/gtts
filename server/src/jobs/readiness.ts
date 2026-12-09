/**
 * Kurulum hazırlık listesi (GET /admin/health → hazirlik): eksik ayarlar ve kayıtlar, sonuçlarıyla.
 * Arıza değil yapılandırma eksikliğidir; alarm açmaz, sistem sağlığı sayfasında listelenir. Kişi verisi
 * dönmez: ofis kodları, ülke/yıl ve sayılar.
 */
import { sql } from "drizzle-orm";
import type { ReadinessItem } from "@gtts/api";
import { queryRows, type Db } from "../db/client.js";
import { istanbulYearMonth, TR_FIXED_HOLIDAYS, TR_RELIGIOUS_FIRST_DAYS } from "../compute/holidays.js";

/** Sunucu ayarlarından gelen, veritabanında olmayan bilgiler. */
export interface ReadinessConfig {
  /** SMTP ve alarm alıcıları tanımlı mı. */
  alarmEmail: boolean;
  /** Ek deposu ve virüs taraması: "clamav" taranıyor, "yok" tarama kapalı, null ek deposu yok. */
  virusScan: "clamav" | "yok" | null;
  /** Günlük yedek servisi kurulu mu (BACKUP_EXPECTED). */
  backupExpected: boolean;
}

const SIRA = { EKSIK: 0, UYARI: 1, TAMAM: 2 } as const;

export async function readiness(db: Db, cfg: ReadinessConfig, now = new Date()): Promise<ReadinessItem[]> {
  const n = now.toISOString();
  const { yil } = istanbulYearMonth(now);
  // Dini bayram tarihleri hazır gelmeyen yıllar (bu yıl ve gelecek yıl): İK girmediyse bayramlar çalışma günü sayılır.
  const tarihsiz = [yil, yil + 1].filter((y) => !TR_RELIGIOUS_FIRST_DAYS[y]);
  // Bugün çalışan sayılanlar (ofis sessizliği alarmıyla aynı tanım).
  const aktif = sql`e.aktif
    AND (e.ayrilis IS NULL OR e.ayrilis >= (${n}::timestamptz AT TIME ZONE e.saat_dilimi)::date)
    AND (e.ise_giris IS NULL OR e.ise_giris <= (${n}::timestamptz AT TIME ZONE e.saat_dilimi)::date)`;
  const [agsiz, cihazsiz, takvim, bayramsiz] = await Promise.all([
    queryRows<{ kod: string; kisi: number }>(
      db,
      sql`SELECT o.kod, count(*)::int AS kisi FROM offices o JOIN employees e ON e.office_id = o.id
          WHERE o.tur = 'OFIS' AND o.kod IS NOT NULL AND cardinality(o.ag_gecidi_maclari) = 0 AND ${aktif}
          GROUP BY o.kod ORDER BY o.kod`,
    ),
    queryRows<{ kod: string; kisi: number }>(
      db,
      sql`SELECT coalesce(o.kod, 'ofissiz') AS kod, count(*)::int AS kisi
          FROM employees e LEFT JOIN offices o ON o.id = e.office_id
          WHERE ${aktif}
            -- Serbest uzman masaüstü uygulamasını kullanmaz: cihazsızlığı eksik değildir.
            AND e.calisma_turu = 'TAM_ZAMANLI'
            AND NOT EXISTS (SELECT 1 FROM devices d WHERE d.employee_id = e.id AND d.aktif AND d.silinme_zamani IS NULL)
          GROUP BY 1 ORDER BY 1`,
    ),
    // Çalışanların ülkeleri için bu yılın ve (aralıkta) gelecek yılın takvimi onaylı mı.
    queryRows<{ ulke: string; yil: number; onayli: boolean }>(
      db,
      sql`WITH u AS (SELECT DISTINCT e.ulke FROM employees e WHERE ${aktif}),
               y AS (SELECT extract(year FROM ${n}::timestamptz AT TIME ZONE 'Europe/Istanbul')::int AS yil
                     UNION ALL
                     SELECT extract(year FROM ${n}::timestamptz AT TIME ZONE 'Europe/Istanbul')::int + 1
                     WHERE extract(month FROM ${n}::timestamptz AT TIME ZONE 'Europe/Istanbul') = 12)
          SELECT u.ulke, y.yil, coalesce(c.onay_zamani IS NOT NULL, false) AS onayli
          FROM u CROSS JOIN y LEFT JOIN holiday_calendars c ON c.ulke = u.ulke AND c.yil = y.yil
          ORDER BY y.yil, u.ulke`,
    ),
    // Türkiye'de çalışan varken o yıla İK'nın girdiği (sabit tatiller dışında, bütün şirkete) resmi tatil yok mu.
    // Tarihler bilinmediğinden yalnızca hiç girilmemiş yıl yakalanır; eksik girilen bayramı takvim onayında İK denetler.
    tarihsiz.length
      ? queryRows<{ yil: number }>(
          db,
          sql`SELECT y.yil FROM unnest(${sql.param(tarihsiz)}::int[]) AS y (yil)
              WHERE EXISTS (SELECT 1 FROM employees e WHERE e.ulke = 'TR' AND ${aktif})
                AND NOT EXISTS (SELECT 1 FROM holidays h
                                WHERE h.aktif AND h.ulke = 'TR' AND h.office_id IS NULL AND h.tur = 'RESMI'
                                  AND h.tarih >= make_date(y.yil, 1, 1) AND h.tarih < make_date(y.yil + 1, 1, 1)
                                  AND h.ad <> ALL(${sql.param(TR_FIXED_HOLIDAYS.map((h) => h.ad))}::text[]))
              ORDER BY y.yil`,
        )
      : Promise.resolve([]),
  ]);

  const items: ReadinessItem[] = [];
  items.push(
    cfg.alarmEmail
      ? { kod: "ALARM_EPOSTA", durum: "TAMAM", mesaj: "Alarmlar sistem yöneticisine e-postayla gider.", hedefler: [] }
      : {
          kod: "ALARM_EPOSTA",
          durum: "EKSIK",
          mesaj: "SMTP_HOST ya da ALARM_EMAIL tanımlı değil: alarmlar e-postayla gitmez, yalnızca bu sayfada görünür.",
          hedefler: [],
        },
  );
  items.push(
    cfg.virusScan === "clamav"
      ? { kod: "VIRUS_TARAMASI", durum: "TAMAM", mesaj: "Ekler kaydedilmeden önce ClamAV ile taranır.", hedefler: [] }
      : cfg.virusScan === "yok"
        ? { kod: "VIRUS_TARAMASI", durum: "UYARI", mesaj: "Virüs taraması kapalı (ATTACHMENT_SCAN=yok): ekler taranmadan kaydedilir.", hedefler: [] }
        : { kod: "VIRUS_TARAMASI", durum: "EKSIK", mesaj: "Ek deposu tanımlı değil (ATTACHMENT_STORE): ek yüklenemez.", hedefler: [] },
  );
  items.push(
    cfg.backupExpected
      ? { kod: "YEDEK", durum: "TAMAM", mesaj: "Günlük şifreli yedek bekleniyor; alınamazsa alarm açılır.", hedefler: [] }
      : {
          kod: "YEDEK",
          durum: "UYARI",
          mesaj: "Yedek servisi beklenmiyor (BACKUP_EXPECTED): yedek alınmasa da alarm açılmaz.",
          hedefler: [],
        },
  );
  items.push(
    agsiz.length
      ? {
          kod: "OFIS_AGI",
          durum: "UYARI",
          mesaj: "Bu ofislerin ağ adresi (modem MAC) tanımlı değil: ofiste mi evde mi çalışıldığı ayırt edilemez. Ofisler sayfasından eklenir.",
          hedefler: agsiz.map((r) => ({ ad: r.kod, sayi: r.kisi })),
        }
      : { kod: "OFIS_AGI", durum: "TAMAM", mesaj: "Çalışanı olan bütün ofislerin ağ adresi tanımlı.", hedefler: [] },
  );
  items.push(cihazsizMaddesi(cihazsiz));
  items.push(tatilMaddesi(yil, takvim.filter((t) => !t.onayli), bayramsiz));
  return items.sort((a, b) => SIRA[a.durum] - SIRA[b.durum]);
}

/**
 * Tatil takvimi: onaylanmamış takvimler ve dini bayram tarihleri girilmemiş yıllar tek maddede (panel maddeyi
 * koduyla gösterir). Bu yıla ait eksik EKSIK, yalnızca gelecek yıla ait eksik UYARI.
 */
function tatilMaddesi(yil: number, onaysiz: { ulke: string; yil: number }[], bayramsiz: { yil: number }[]): ReadinessItem {
  if (!onaysiz.length && !bayramsiz.length) return { kod: "TATIL_TAKVIMI", durum: "TAMAM", mesaj: "Tatil takvimleri onaylı.", hedefler: [] };
  const mesaj: string[] = [];
  if (onaysiz.length) {
    mesaj.push("Tatil takvimi onaylanmamış: onaylanana kadar hazır gelen tatiller kullanılır, İK eklemeleri kesinleşmez. Tatiller sayfasından onaylanır.");
  }
  if (bayramsiz.length) {
    const sonYil = Math.max(...Object.keys(TR_RELIGIOUS_FIRST_DAYS).map(Number));
    mesaj.push(
      `Dini bayram tarihleri sistemde yok (Diyanet takvimi ${sonYil} yılına kadar hazır gelir): İK, Ramazan ve Kurban bayramlarını ` +
        "arifeleriyle resmi tatil olarak Tatiller sayfasından girmeli; girilene kadar bayram günleri çalışma günü sayılır.",
    );
  }
  return {
    kod: "TATIL_TAKVIMI",
    durum: onaysiz.some((t) => t.yil === yil) || bayramsiz.some((b) => b.yil === yil) ? "EKSIK" : "UYARI",
    mesaj: mesaj.join(" "),
    hedefler: [
      ...onaysiz.map((t) => ({ ad: `${t.ulke} ${t.yil}`, sayi: null })),
      ...bayramsiz.map((b) => ({ ad: `TR ${b.yil} dini bayramlar`, sayi: null })),
    ],
  };
}

function cihazsizMaddesi(rows: { kod: string; kisi: number }[]): ReadinessItem {
  const toplam = rows.reduce((s, r) => s + r.kisi, 0);
  return toplam
    ? {
        kod: "CIHAZSIZ_CALISAN",
        durum: "UYARI",
        mesaj: `${toplam} çalışanın kayıtlı bilgisayarı yok: çalışma süresi ölçülmez ve ofis sessizliği alarmında beklenmez. Bilgisayarlarına SyncHUB kurulup kaydedilmeli.`,
        hedefler: rows.map((r) => ({ ad: r.kod, sayi: r.kisi })),
      }
    : { kod: "CIHAZSIZ_CALISAN", durum: "TAMAM", mesaj: "Bütün çalışanların kayıtlı bilgisayarı var.", hedefler: [] };
}
