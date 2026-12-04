/**
 * Deneme CRM'inin organizasyon dosyası (DEV_CRM_DATA_FILE) ve Zaman Servisine aktarımı.
 * Dosya, gerçek CRM'in göndereceği `POST /sync/employees` gövdesidir; üstüne ofisler
 * (`PUT /admin/offices/{kod}`) ve kişi başına token rolleri eklenir.
 */
import type { AdminOffice, SyncRequest } from "@gtts/api";

type SyncEmployee = SyncRequest["personel"][number];

export interface CrmData {
  ofisler: AdminOffice[];
  birimler: SyncRequest["birimler"];
  /** `roller`: token'daki roller (IK, MUHASEBE, SISTEM_YONETICISI). */
  personel: (SyncEmployee & { roller?: string[] })[];
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function call(url: string, method: string, token: string, body: unknown) {
  const res = await fetch(url, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${url} → ${res.status} ${text}`);
  return JSON.parse(text) as unknown;
}

/**
 * Ofisleri, birimleri ve personeli aktarır. Ofis kaydı sistem yöneticisinin token'ını, ofis müdürü de
 * kişinin Zaman Servisinde var olmasını ister; ilk kurulumda bunlar yoksa personel önce ofissiz
 * gönderilir, ofisler kaydedilir, sonra personel ofisleriyle yeniden gönderilir. Zaman Servisi henüz
 * açılmamışsa 10 sn arayla yeniden dener.
 */
export async function pushToTimeService(
  apiUrl: string,
  data: CrmData,
  serviceToken: () => Promise<string>,
  adminToken: (() => Promise<string>) | null,
): Promise<void> {
  const personel = data.personel.map(({ roller: _r, ...p }) => p);
  const sync = async (body: unknown) => call(`${apiUrl}/sync/employees`, "POST", await serviceToken(), body);
  const putOffices = async () => {
    if (!adminToken) {
      if (data.ofisler.length > 0) console.warn("ofisler aktarılmadı: SISTEM_YONETICISI rolünde personel yok");
      return;
    }
    for (const { kod, ...ofis } of data.ofisler) {
      await call(`${apiUrl}/admin/offices/${encodeURIComponent(kod)}`, "PUT", await adminToken(), ofis);
    }
  };
  for (let attempt = 1; ; attempt++) {
    try {
      try {
        await putOffices();
      } catch (err) {
        console.log("ofisler ilk kurulum sırasıyla kaydediliyor:", err instanceof Error ? err.message : err);
        await sync({ birimler: data.birimler, personel: personel.map((p) => ({ ...p, ofis_kodu: null })) });
        await putOffices();
      }
      console.log("aktarım:", JSON.stringify(await sync({ birimler: data.birimler, personel })));
      return;
    } catch (err) {
      console.error(`aktarım denemesi ${attempt} başarısız:`, err instanceof Error ? err.message : err);
      await sleep(10_000);
    }
  }
}
