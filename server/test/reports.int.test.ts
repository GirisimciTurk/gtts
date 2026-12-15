/**
 * CRM raporları: aylık bordro çıktısı. TEST_DATABASE_URL tanımlı değilse atlanır; veritabanı sıfırlanır.
 */
import { randomUUID } from "node:crypto";
import { inflateRawSync } from "node:zlib";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { CompanyPool, createDb } from "../src/db/client.js";
import { migrate } from "../src/db/migrate.js";
import { createTestAuth, type TestAuth } from "./helpers/auth.js";

const url = process.env.TEST_DATABASE_URL;
const SAAT = 3600;

describe.skipIf(!url)("GET /crm-reports/payroll", () => {
  let pool: pg.Pool;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let auth: TestAuth;
  const id = { ali: randomUUID(), john: randomUUID(), ik: randomUUID(), muh: randomUUID() };

  const get = async (kim: string, query: string, roller: string[] = []) =>
    app.inject({ method: "GET", url: `/api/v1/crm-reports/payroll?${query}`, headers: { authorization: `Bearer ${await auth.userToken(kim, { roller })}` } });

  /** Günlük özet: yerel 09:00'da geliş (İstanbul, UTC+3), net çalışma kadar sonra çıkış. */
  async function gun(kim: string, tarih: string, netSaat: number, durum = "NORMAL", beklenenSaat = 9) {
    const gelis = netSaat > 0 ? new Date(`${tarih}T06:00:00Z`) : null;
    const cikis = gelis ? new Date(gelis.getTime() + netSaat * SAAT * 1000) : null;
    await pool.query(
      `INSERT INTO daily_summaries (employee_id, is_gunu, gelis, cikis, tahmini_cikis, gun_durumu, net_calisma_sn, beklenen_sn,
         tatil_calismasi_sn, aciklanmamis_sn, gunluk_sinir_asildi)
       VALUES ($1, $2, $3, $4, false, $5, $6, $7, 0, 600, $8)`,
      [kim, tarih, gelis, cikis, durum, netSaat * SAAT, beklenenSaat * SAAT, netSaat > 11],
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
    const kisi = (k: keyof typeof id, ad: string, ofis: number, ulke = "TR", tz = "Europe/Istanbul") =>
      pool.query(`INSERT INTO employees (id, crm_personel_id, ad_soyad, office_id, ulke, saat_dilimi) VALUES ($1, $2, $3, $4, $5, $6)`, [id[k], k, ad, ofis, ulke, tz]);
    await kisi("ali", "Ali; Yılmaz", 1);
    await kisi("john", "John Smith", 2, "US", "America/New_York");
    await kisi("ik", "İK Uzmanı", 1);
    await kisi("muh", "Muhasebeci", 1);

    // Ali: 28 Eylül haftası (Ekim'de biter) 5×10 sa = 50 sa → 5 sa fazla; 5 Ekim haftası 45 sa → fazla yok.
    for (const d of ["2026-09-28", "2026-09-29", "2026-09-30", "2026-10-01", "2026-10-02"]) await gun(id.ali, d, 10);
    for (const d of ["2026-10-05", "2026-10-06", "2026-10-07", "2026-10-08", "2026-10-09"]) await gun(id.ali, d, 9);
    await gun(id.ali, "2026-10-12", 0, "IZIN");
    await gun(id.ali, "2026-10-13", 0, "RAPORLU");
    await gun(id.ali, "2026-10-14", 0); // gelmedi
    await gun(id.ali, "2026-10-15", 0, "YARIM_GUN_IZIN");
    // 26 Ekim haftası Kasım'da biter: Ekim çıktısında fazla çalışma olarak sayılmaz.
    for (const d of ["2026-10-26", "2026-10-27", "2026-10-28", "2026-10-29", "2026-10-30"]) await gun(id.ali, d, 12);
    // John (ABD): haftalık 45 saat kuralı uygulanmaz.
    for (const d of ["2026-10-05", "2026-10-06", "2026-10-07", "2026-10-08", "2026-10-09"]) await gun(id.john, d, 10);

    auth = await createTestAuth();
    app = await buildApp(createDb(pool), { logger: false }, { userAuth: auth.userAuth });
  });

  afterAll(async () => {
    await app?.close();
    await pool?.end();
  });

  it("yalnızca İK ve muhasebe alır; gelecek ay ve bilinmeyen ofis reddedilir", async () => {
    expect((await get("ali", "ay=2026-10")).statusCode).toBe(403);
    expect((await get("ik", "ay=2026-10", ["IK"])).statusCode).toBe(200);
    expect((await get("muh", "ay=2026-10", ["MUHASEBE"])).statusCode).toBe(200);
    expect((await get("ik", "ay=2027-01", ["IK"])).statusCode).toBe(400);
    expect((await get("ik", "ay=2026-13", ["IK"])).statusCode).toBe(400);
    expect((await get("ik", "ay=2026-10&ofis=XXX", ["IK"])).statusCode).toBe(404);
  });

  it("kişi bazında toplamlar ve haftanın bittiği aya yazılan fazla çalışma", async () => {
    const r = (await get("ik", "ay=2026-10", ["IK"])).json();
    expect(r.kesin).toBe(true);
    const ali = r.kisiler.find((k: { crm_personel_id: string }) => k.crm_personel_id === "ali");
    expect(ali.gunler.map((g: { tarih: string }) => g.tarih)).not.toContain("2026-09-28");
    expect(ali.haftalar).toEqual([
      { hafta_baslangic: "2026-09-28", net_calisma_sn: 50 * SAAT, fazla_sn: 5 * SAAT, onayli_fazla_sn: null, onay_bekliyor: true },
      { hafta_baslangic: "2026-10-05", net_calisma_sn: 45 * SAAT, fazla_sn: 0, onayli_fazla_sn: null, onay_bekliyor: false },
      { hafta_baslangic: "2026-10-12", net_calisma_sn: 0, fazla_sn: 0, onayli_fazla_sn: null, onay_bekliyor: false },
    ]);
    expect(ali.toplam).toEqual({
      calisilan_gun: 12,
      net_calisma_sn: (2 * 10 + 5 * 9 + 5 * 12) * SAAT,
      beklenen_sn: 16 * 9 * SAAT,
      haftalik_fazla_sn: 5 * SAAT,
      onayli_fazla_sn: 0,
      onay_bekleyen_hafta: 1,
      tatil_calismasi_sn: 0,
      aciklanmamis_sn: 16 * 600,
      izin_gun: 1.5,
      raporlu_gun: 1,
      devamsiz_gun: 1,
    });
    const john = r.kisiler.find((k: { crm_personel_id: string }) => k.crm_personel_id === "john");
    expect(john.toplam.haftalik_fazla_sn).toBeNull();
    expect(john.haftalar).toEqual([]);
    // Ofis süzgeci.
    const bos = (await get("ik", "ay=2026-10&ofis=BOS", ["IK"])).json();
    expect(bos.kisiler.map((k: { crm_personel_id: string }) => k.crm_personel_id)).toEqual(["john"]);
    // Denetim kaydı.
    const { rows } = await pool.query(`SELECT yapan, hedef FROM audit_log WHERE islem = 'BORDRO_CIKTISI'`);
    expect(rows).toContainEqual({ yapan: id.ik, hedef: "2026-10" });
  });

  it("arifedeki tam gün izin yarım gün sayılır (bakiyeden düşülenle aynı); başka ülkenin arifesi sayılmaz", async () => {
    const arife = randomUUID();
    await pool.query(`INSERT INTO holidays (id, tarih, ad, ulke, kapsam, tur) VALUES ($1, '2026-10-16', 'Test arifesi', 'TR', 'OGLEDEN_SONRA', 'RESMI')`, [arife]);
    await gun(id.ali, "2026-10-16", 0, "IZIN", 0);
    try {
      const izin = async () =>
        (await get("ik", "ay=2026-10", ["IK"])).json().kisiler.find((k: { crm_personel_id: string }) => k.crm_personel_id === "ali").toplam.izin_gun;
      expect(await izin()).toBe(2); // 1 (12 Ekim) + 0,5 (yarım gün izin) + 0,5 (arife)
      await pool.query(`UPDATE holidays SET ulke = 'US' WHERE id = $1`, [arife]);
      expect(await izin()).toBe(2.5);
      await pool.query(`UPDATE holidays SET ulke = 'TR', aktif = false WHERE id = $1`, [arife]);
      expect(await izin()).toBe(2.5);
    } finally {
      await pool.query(`DELETE FROM daily_summaries WHERE employee_id = $1 AND is_gunu = '2026-10-16'`, [id.ali]);
      await pool.query(`DELETE FROM holidays WHERE id = $1`, [arife]);
    }
  });

  it("raporlu gün takvim günüyle: rapordaki hafta sonu gün durumunda HAFTA_TATILI ama bordroda raporlu", async () => {
    const rapor = randomUUID();
    await pool.query(
      `INSERT INTO leave_requests (id, employee_id, leave_type_id, baslangic, bitis, durum, talep_eden)
       VALUES ($1, $2, (SELECT id FROM leave_types WHERE ozel_nitelikli LIMIT 1), '2026-10-17T05:00:00+03:00', '2026-10-20T05:00:00+03:00', 'ONAYLANDI', $2)`,
      [rapor, id.ali],
    );
    await gun(id.ali, "2026-10-17", 0, "HAFTA_TATILI", 0);
    await gun(id.ali, "2026-10-18", 0, "HAFTA_TATILI", 0);
    await gun(id.ali, "2026-10-19", 0, "RAPORLU", 0);
    await gun(id.ali, "2026-10-20", 0, "HAFTA_TATILI", 0); // raporun bittiği an bu günün başı: sayılmaz
    try {
      const toplam = async () =>
        (await get("ik", "ay=2026-10", ["IK"])).json().kisiler.find((k: { crm_personel_id: string }) => k.crm_personel_id === "ali").toplam;
      expect(await toplam()).toMatchObject({ raporlu_gun: 4, izin_gun: 1.5 }); // 13 Ekim + 17, 18, 19 Ekim
      // İK onayı bekleyen rapor da raporlu sayılır (gün hesabındaki gibi); reddedilen sayılmaz.
      await pool.query(`UPDATE leave_requests SET durum = 'BEKLIYOR' WHERE id = $1`, [rapor]);
      expect((await toplam()).raporlu_gun).toBe(4);
      await pool.query(`UPDATE leave_requests SET durum = 'REDDEDILDI' WHERE id = $1`, [rapor]);
      expect((await toplam()).raporlu_gun).toBe(2); // 19 Ekim'in özeti henüz yeniden hesaplanmadı
    } finally {
      await pool.query(`DELETE FROM daily_summaries WHERE employee_id = $1 AND is_gunu BETWEEN '2026-10-17' AND '2026-10-20'`, [id.ali]);
      await pool.query(`DELETE FROM leave_requests WHERE id = $1`, [rapor]);
    }
  });

  it("CSV: Excel uyumlu, başlıklar ve sayılar isteyenin diline ve bölgesine göre", async () => {
    const ozet = await get("ik", "ay=2026-10&format=csv", ["IK"]);
    expect(ozet.statusCode).toBe(200);
    expect(ozet.headers["content-type"]).toMatch(/^text\/csv/);
    expect(ozet.headers["content-disposition"]).toBe('attachment; filename="bordro-2026-10.csv"');
    const satirlar = ozet.body.replace(/^﻿/, "").trimEnd().split("\r\n");
    expect(ozet.body.startsWith("﻿")).toBe(true);
    expect(satirlar[0]).toBe(
      "Sicil no;Ad soyad;Ofis;Çalışılan gün;Net çalışma (sa);Beklenen (sa);Haftalık 45 saati aşan (sa);Onaylı fazla çalışma (sa);Tatilde çalışma (sa);İzinli gün;Raporlu gün;Devamsız gün;Açıklanmamış (sa, bilgi)",
    );
    expect(satirlar).toContain('ali;"Ali; Yılmaz";İstanbul;12;125,00;144,00;5,00;0,00;0,00;1,5;1;1;2,67');
    expect(satirlar.find((s) => s.startsWith("john;"))).toBe("john;John Smith;Boston;5;50,00;45,00;;;0,00;0;0;0;0,83");

    await pool.query(`INSERT INTO employee_preferences (employee_id, dil, bolge, saat_sistemi, para_birimi, hafta_baslangici) VALUES ($1, 'en', 'en-US', 12, 'USD', 0)`, [id.muh]);
    const gunluk = await get("muh", "ay=2026-10&format=csv&gorunum=gunluk&ofis=IST", ["MUHASEBE"]);
    expect(gunluk.headers["content-disposition"]).toBe('attachment; filename="bordro-2026-10-IST-gunluk.csv"');
    const g = gunluk.body.replace(/^﻿/, "").trimEnd().split("\r\n");
    expect(g[0]).toBe("Employee no;Name;Date;Day status;Arrival;Departure;Departure estimated;Net work (h);Expected (h);Holiday work (h);Over 11 h;Unexplained (h, info)");
    expect(g).toContain('ali;"Ali; Yılmaz";2026-10-26;NORMAL;2026-10-26 09:00;2026-10-26 21:00;;12.00;9.00;0.00;yes;0.17');
    expect(g).toContain('ali;"Ali; Yılmaz";2026-10-14;NORMAL;;;;0.00;9.00;0.00;;0.17');
  });

  /** ZIP paketindeki dosyalar (merkez dizinden). */
  function unzip(b: Buffer): Map<string, string> {
    const out = new Map<string, string>();
    const son = b.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
    let o = b.readUInt32LE(son + 16);
    for (let i = 0; i < b.readUInt16LE(son + 10); i++) {
      expect(b.readUInt32LE(o)).toBe(0x02014b50);
      const [boy, adBoy, yerel] = [b.readUInt32LE(o + 20), b.readUInt16LE(o + 28), b.readUInt32LE(o + 42)];
      const ad = b.subarray(o + 46, o + 46 + adBoy).toString("utf8");
      const veri = yerel + 30 + b.readUInt16LE(yerel + 26) + b.readUInt16LE(yerel + 28);
      out.set(ad, inflateRawSync(b.subarray(veri, veri + boy)).toString("utf8"));
      o += 46 + adBoy;
    }
    return out;
  }

  it("XLSX: özet ve günlük iki sayfa, sayılar biçimli hücre", async () => {
    const res = await get("ik", "ay=2026-10&format=xlsx", ["IK"]);
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toBe("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    expect(res.headers["content-disposition"]).toBe('attachment; filename="bordro-2026-10.xlsx"');
    const dosyalar = unzip(res.rawPayload);
    expect([...dosyalar.keys()]).toEqual([
      "[Content_Types].xml", "_rels/.rels", "xl/workbook.xml", "xl/_rels/workbook.xml.rels", "xl/styles.xml",
      "xl/worksheets/sheet1.xml", "xl/worksheets/sheet2.xml",
    ]);
    expect(dosyalar.get("xl/workbook.xml")).toContain('<sheet name="Özet" sheetId="1" r:id="rId1"/><sheet name="Günlük" sheetId="2" r:id="rId2"/>');
    const ozet = dosyalar.get("xl/worksheets/sheet1.xml")!;
    expect(ozet).toContain('<c r="A1" t="inlineStr" s="1"><is><t xml:space="preserve">Sicil no</t></is></c>');
    // Ali ikinci satırda (ada göre sıralı): adındaki ; korunur, net 125 sa iki ondalık biçimli sayı.
    expect(ozet).toContain('<c r="B2" t="inlineStr"><is><t xml:space="preserve">Ali; Yılmaz</t></is></c>');
    expect(ozet).toContain('<c r="E2" s="4"><v>125</v></c>');
    expect(ozet).toContain('<c r="J2" s="3"><v>1.5</v></c>');
    // John için haftalık kural yok: hücre boş bırakılır.
    expect(ozet).not.toMatch(/<c r="G3"/);
    const gunluk = dosyalar.get("xl/worksheets/sheet2.xml")!;
    expect(gunluk).toContain('<t xml:space="preserve">2026-10-26 09:00</t>');
  });
});
