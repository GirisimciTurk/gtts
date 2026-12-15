/**
 * Kişi başına geliş-çıkış çizelgesi (puantaj dosyaları): her çalışan için ayrı Excel, hepsi tek ZIP'te.
 * TEST_DATABASE_URL tanımlı değilse atlanır; veritabanı sıfırlanır.
 */
import { randomUUID } from "node:crypto";
import { inflateRawSync } from "node:zlib";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AttendanceSheetsResponse } from "@gtts/api";
import { buildApp } from "../src/app.js";
import { CompanyPool, createDb } from "../src/db/client.js";
import { migrate } from "../src/db/migrate.js";
import { createTestAuth, type TestAuth } from "./helpers/auth.js";

const url = process.env.TEST_DATABASE_URL;

/** ZIP paketindeki dosyalar (merkez dizinden), sırayla. */
function unzip(b: Buffer): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
  const son = b.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  let o = b.readUInt32LE(son + 16);
  for (let i = 0; i < b.readUInt16LE(son + 10); i++) {
    expect(b.readUInt32LE(o)).toBe(0x02014b50);
    const [boy, adBoy, yerel] = [b.readUInt32LE(o + 20), b.readUInt16LE(o + 28), b.readUInt32LE(o + 42)];
    const ad = b.subarray(o + 46, o + 46 + adBoy).toString("utf8");
    const veri = yerel + 30 + b.readUInt16LE(yerel + 26) + b.readUInt16LE(yerel + 28);
    out.set(ad, inflateRawSync(b.subarray(veri, veri + boy)));
    o += 46 + adBoy;
  }
  return out;
}

/** Excel sayfasının hücreleri: "A1" → metin ya da sayı. */
function hucreler(xlsx: Buffer): Map<string, string> {
  const sayfa = unzip(xlsx).get("xl/worksheets/sheet1.xml")!.toString("utf8");
  const out = new Map<string, string>();
  for (const m of sayfa.matchAll(/<c r="([A-Z]+\d+)"[^>]*>(?:<is><t xml:space="preserve">([^<]*)<\/t><\/is>|<v>([^<]*)<\/v>)<\/c>/g)) out.set(m[1]!, m[2] ?? m[3]!);
  return out;
}

describe.skipIf(!url)("GET /crm-reports/attendance-sheets", () => {
  let pool: pg.Pool;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let auth: TestAuth;
  const id = { ali: randomUUID(), ali2: randomUUID(), john: randomUUID(), ser: randomUUID(), ik: randomUUID(), muh: randomUUID() };

  const get = async (kim: string, query: string, roller: string[] = []) =>
    app.inject({ method: "GET", url: `/api/v1/crm-reports/attendance-sheets?${query}`, headers: { authorization: `Bearer ${await auth.userToken(kim.toUpperCase(), { roller })}` } });

  async function gun(kim: string, tarih: string, durum: string, gelis: string | null, cikis: string | null, o: { tahmini?: boolean; beklenen?: number } = {}) {
    await pool.query(
      `INSERT INTO daily_summaries (employee_id, is_gunu, gelis, cikis, tahmini_cikis, gun_durumu, net_calisma_sn, beklenen_sn,
         tatil_calismasi_sn, aciklanmamis_sn, gunluk_sinir_asildi)
       VALUES ($1, $2, $3, $4, $5, $6, 0, $7, 0, 0, false)`,
      [kim, tarih, gelis, cikis, o.tahmini ?? false, durum, o.beklenen ?? 9 * 3600],
    );
  }

  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: url });
    await admin.connect();
    await admin.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await admin.end();
    await migrate(url!, () => {});
    pool = new CompanyPool({ connectionString: url });
    await pool.query(`INSERT INTO offices (id, ad, kod) VALUES (1, 'İstanbul', 'IST'), (2, 'Boston', 'BOS')`);
    const kisi = (k: keyof typeof id, ad: string | null, ofis: number, tz = "Europe/Istanbul", tur = "TAM_ZAMANLI") =>
      pool.query(`INSERT INTO employees (id, crm_personel_id, ad_soyad, office_id, saat_dilimi, calisma_turu) VALUES ($1, $2, $3, $4, $5, $6)`, [
        id[k], k.toUpperCase(), ad, ofis, tz, tur,
      ]);
    await kisi("ali", "Ali Yılmaz", 1);
    await kisi("ali2", "Ali: Yılmaz", 1); // adı dosya adında geçersiz karakter taşıyor
    await kisi("john", "John Smith", 2, "America/New_York");
    await kisi("ser", "Serbest Uzman", 1, "Europe/Istanbul", "SERBEST");
    await kisi("ik", "İK Uzmanı", 1);
    await kisi("muh", "Muhasebeci", 1);

    // Ali (İstanbul, UTC+3): 5 Ekim Pazartesi 09:00–18:00; 6 Ekim izinli; 7 Ekim gelmedi; 8 Ekim gece 01:30'a kadar;
    // 9 Ekim çıkış tahmini; 10 Ekim hafta tatili; 11 Ekim kaydı yok.
    await gun(id.ali, "2026-10-05", "NORMAL", "2026-10-05T06:00:00Z", "2026-10-05T15:00:00Z");
    await gun(id.ali, "2026-10-06", "IZIN", null, null);
    await gun(id.ali, "2026-10-07", "NORMAL", null, null);
    await gun(id.ali, "2026-10-08", "NORMAL", "2026-10-08T07:15:00Z", "2026-10-08T22:30:00Z");
    await gun(id.ali, "2026-10-09", "NORMAL", "2026-10-09T05:45:00Z", "2026-10-09T14:05:00Z", { tahmini: true });
    await gun(id.ali, "2026-10-10", "HAFTA_TATILI", null, null, { beklenen: 0 });
    // John (New York, UTC-4): kendi yerel saatiyle.
    await gun(id.john, "2026-10-05", "NORMAL", "2026-10-05T13:00:00Z", "2026-10-05T21:30:00Z");
    // Serbest uzmanın aralıkta kaydı yok: listeye girmez (bordroyla aynı kural).
    auth = await createTestAuth();
    app = await buildApp(createDb(pool), { logger: false }, { userAuth: auth.userAuth });
  });

  afterAll(async () => {
    await app?.close();
    await pool?.end();
  });

  it("yalnızca İK ve muhasebe alır; aralık, gelecek tarih ve bilinmeyen ofis denetlenir", async () => {
    expect((await get("ali", "from=2026-10-05&to=2026-10-11")).statusCode).toBe(403);
    expect((await get("ik", "from=2026-10-05&to=2026-10-11", ["IK"])).statusCode).toBe(200);
    expect((await get("muh", "from=2026-10-05&to=2026-10-11", ["MUHASEBE"])).statusCode).toBe(200);
    expect((await get("ik", "from=2026-10-11&to=2026-10-05", ["IK"])).statusCode).toBe(400);
    expect((await get("ik", "from=2025-01-01&to=2026-10-05", ["IK"])).statusCode).toBe(400);
    expect((await get("ik", "from=2026-10-05&to=2099-01-01", ["IK"])).statusCode).toBe(400);
    expect((await get("ik", "from=2026-10-05&to=2026-10-11&ofis=XXX", ["IK"])).statusCode).toBe(404);
    expect((await get("ik", `from=2026-10-05&to=2026-10-11&kisi=${randomUUID()}&format=xlsx`, ["IK"])).statusCode).toBe(404);
  });

  it("JSON: aralığın her günü; serbest uzman yok; denetim kaydı", async () => {
    const res = await get("ik", "from=2026-10-05&to=2026-10-11", ["IK"]);
    const r = res.json<AttendanceSheetsResponse>();
    expect(r.kesin).toBe(true);
    expect(r.kisiler.map((k) => k.crm_personel_id).sort()).toEqual(["ALI", "ALI2", "IK", "JOHN", "MUH"]);
    const ali = r.kisiler.find((k) => k.crm_personel_id === "ALI")!;
    expect(ali.gunler.map((g) => g.tarih)).toEqual(["2026-10-05", "2026-10-06", "2026-10-07", "2026-10-08", "2026-10-09", "2026-10-10", "2026-10-11"]);
    expect(ali.gunler[2]).toMatchObject({ gun_durumu: "NORMAL", gelis: null, gelmedi: true });
    expect(ali.gunler[5]).toMatchObject({ gun_durumu: "HAFTA_TATILI", gelmedi: false });
    expect(ali.gunler[6]).toMatchObject({ gun_durumu: null, gelis: null, cikis: null, gelmedi: false });
    // Ofis süzgeci.
    const bos = (await get("ik", "from=2026-10-05&to=2026-10-11&ofis=BOS", ["IK"])).json<AttendanceSheetsResponse>();
    expect(bos.kisiler.map((k) => k.crm_personel_id)).toEqual(["JOHN"]);
    const { rows } = await pool.query(`SELECT hedef, ayrinti FROM audit_log WHERE islem = 'PUANTAJ_DOSYALARI' AND yapan = $1 ORDER BY id`, [id.ik]);
    expect(rows[0]).toMatchObject({ hedef: "2026-10-05/2026-10-11", ayrinti: { format: "json", kisi_sayisi: 5, ofis: null } });
  });

  it("XLSX: her kişi için ayrı Excel, hepsi tek ZIP'te", async () => {
    const res = await get("ik", "from=2026-10-05&to=2026-10-11&format=xlsx", ["IK"]);
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toBe("application/zip");
    expect(res.headers["content-disposition"]).toBe('attachment; filename="puantaj-2026-10-05_2026-10-11.zip"');
    const dosyalar = unzip(res.rawPayload);
    // Dosya adındaki geçersiz karakter (":") atılır.
    expect([...dosyalar.keys()].sort()).toEqual([
      "Ali Yılmaz (ALI).xlsx", "Ali Yılmaz (ALI2).xlsx", "John Smith (JOHN).xlsx", "Muhasebeci (MUH).xlsx", "İK Uzmanı (IK).xlsx",
    ]);

    const ali = hucreler(dosyalar.get("Ali Yılmaz (ALI).xlsx")!);
    expect(ali.get("A1")).toBe("Ali Yılmaz (ALI)");
    expect(ali.get("A2")).toBe("Ofis: İstanbul");
    expect(ali.get("A3")).toBe("05.10.2026 – 11.10.2026");
    // Başlık beşinci satırda; günler altında.
    expect([ali.get("A5"), ali.get("B5"), ali.get("C5"), ali.get("D5"), ali.get("E5")]).toEqual(["Tarih", "Gün", "Geliş", "Çıkış", "Açıklama"]);
    expect([ali.get("A6"), ali.get("B6"), ali.get("C6"), ali.get("D6"), ali.get("E6")]).toEqual(["05.10.2026", "Pazartesi", "09:00", "18:00", undefined]);
    expect(ali.get("E7")).toBe("İzinli");
    expect(ali.get("E8")).toBe("Gelmedi");
    expect([ali.get("C9"), ali.get("D9")]).toEqual(["10:15", "01:30 (+1)"]);
    expect([ali.get("C10"), ali.get("D10"), ali.get("E10")]).toEqual(["08:45", "17:05", "çıkış tahmini (son etkinlikten)"]);
    expect(ali.get("E11")).toBe("Hafta tatili");
    expect([ali.get("A12"), ali.get("C12"), ali.get("E12")]).toEqual(["11.10.2026", undefined, "Kayıt yok"]);

    // John kendi saat dilimiyle (New York).
    const john = hucreler(dosyalar.get("John Smith (JOHN).xlsx")!);
    expect([john.get("C6"), john.get("D6")]).toEqual(["09:00", "17:30"]);
  });

  it("kisi ile yalnızca o kişinin Excel dosyası iner; İngilizce başlıklar tercihe uyar", async () => {
    await pool.query(`INSERT INTO employee_preferences (employee_id, dil, bolge, saat_sistemi, para_birimi, hafta_baslangici) VALUES ($1, 'en', 'en-GB', 24, 'GBP', 1)`, [id.muh]);
    const res = await get("muh", `from=2026-10-05&to=2026-10-11&kisi=${id.ali}&format=xlsx`, ["MUHASEBE"]);
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toBe("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    expect(res.headers["content-disposition"]).toBe(
      `attachment; filename="puantaj-ALI-2026-10-05_2026-10-11.xlsx"; filename*=UTF-8''${encodeURIComponent("Ali Yılmaz 2026-10-05_2026-10-11.xlsx")}`,
    );
    const ali = hucreler(res.rawPayload);
    expect([ali.get("A5"), ali.get("C5"), ali.get("D5"), ali.get("E5")]).toEqual(["Date", "Arrival", "Departure", "Note"]);
    expect([ali.get("B6"), ali.get("E7"), ali.get("E8")]).toEqual(["Monday", "On leave", "Absent"]);
  });
});
