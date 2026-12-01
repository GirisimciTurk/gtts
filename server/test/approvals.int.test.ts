/**
 * Onay yönlendirmesi ve saha bildirimi kararı. TEST_DATABASE_URL tanımlı değilse atlanır; veritabanı sıfırlanır.
 */
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { createDb, type Db } from "../src/db/client.js";
import { migrate } from "../src/db/migrate.js";
import { resolveApprover } from "../src/approvals/approver.js";
import { createTestAuth, type TestAuth } from "./helpers/auth.js";

const url = process.env.TEST_DATABASE_URL;
const GUN = "2026-11-25";

describe.skipIf(!url)("onay yönlendirmesi ve saha kararı", () => {
  let pool: pg.Pool;
  let db: Db;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let auth: TestAuth;
  const kisiler = ["ali", "ayse", "lider", "can", "mudur", "gm", "vekil"] as const;
  const id = Object.fromEntries(kisiler.map((k) => [k, randomUUID()])) as Record<(typeof kisiler)[number], string>;
  const birim = { sirket: randomUUID(), dept: randomUUID(), a: randomUUID(), b: randomUUID() };
  const saha = randomUUID();

  const call = async (kim: string, method: "GET" | "POST", path: string, payload?: object) =>
    app.inject({ method, url: `/api/v1${path}`, headers: { authorization: `Bearer ${await auth.userToken(kim)}` }, payload });

  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: url });
    await admin.connect();
    await admin.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await admin.end();
    await migrate(url!, () => {});
    pool = new pg.Pool({ connectionString: url });
    db = createDb(pool);
    for (const k of kisiler) {
      await pool.query(`INSERT INTO employees (id, crm_personel_id, ad_soyad, mesai_baslangic, mesai_bitis) VALUES ($1, $2, $3, '09:00', '18:00')`, [id[k], k, k]);
    }
    await pool.query(
      `INSERT INTO org_units (id, ad, tur, ust_birim_id, yonetici_id) VALUES
         ($1, 'Şirket', 'SIRKET', NULL, $5), ($2, 'Yazılım', 'DEPARTMAN', $1, $6), ($3, 'Ekip A', 'EKIP', $2, $7), ($4, 'Ekip B', 'EKIP', $2, NULL)`,
      [birim.sirket, birim.dept, birim.a, birim.b, id.gm, id.mudur, id.lider],
    );
    const uyelik: [string, string][] = [
      [id.ali, birim.a], [id.ayse, birim.a], [id.lider, birim.a], [id.can, birim.b], [id.vekil, birim.b], [id.mudur, birim.dept], [id.gm, birim.sirket],
    ];
    for (const [e, u] of uyelik) await pool.query(`INSERT INTO unit_memberships (employee_id, unit_id, baslangic) VALUES ($1, $2, '2026-01-01')`, [e, u]);
    await pool.query(`INSERT INTO leave_types (id, ad, birim, bakiyeden_duser) VALUES (1, 'Yıllık izin', 'GUN', true)`);
    await pool.query(
      `INSERT INTO field_days (id, employee_id, planlanan, crm_musteri_id, not_metni, durum) VALUES ($1, $2, '[2026-11-25T06:00Z,2026-11-25T15:00Z)', 'M-1', 'Kurulum', 'BEKLIYOR')`,
      [saha, id.ali],
    );
    auth = await createTestAuth();
    app = await buildApp(db, { logger: false }, { userAuth: auth.userAuth });
  });

  afterAll(async () => {
    await app?.close();
    await pool?.end();
  });

  describe("yönlendirme", () => {
    it("doğrudan yönetici; yönetici kendi talebinde üst birim; yöneticisiz ekipte üst birim", async () => {
      expect(await resolveApprover(db, id.ali, GUN)).toBe(id.lider);
      expect(await resolveApprover(db, id.lider, GUN)).toBe(id.mudur);
      expect(await resolveApprover(db, id.can, GUN)).toBe(id.mudur);
      expect(await resolveApprover(db, id.mudur, GUN)).toBe(id.gm);
      expect(await resolveApprover(db, id.gm, GUN)).toBeNull();
    });

    it("yönetici izinliyse ve vekili yoksa üst kademe; vekalet varsa vekil", async () => {
      const izin = randomUUID();
      await pool.query(
        `INSERT INTO leave_requests (id, employee_id, leave_type_id, baslangic, bitis, durum, talep_eden) VALUES ($1, $2, 1, now() - interval '1 day', now() + interval '1 day', 'ONAYLANDI', $2)`,
        [izin, id.lider],
      );
      expect(await resolveApprover(db, id.ali, GUN)).toBe(id.mudur);
      const vekalet = randomUUID();
      await pool.query(
        `INSERT INTO delegations (id, veren_id, vekil_id, baslangic, bitis) VALUES ($1, $2, $3, now() - interval '1 hour', now() + interval '1 day')`,
        [vekalet, id.lider, id.vekil],
      );
      expect(await resolveApprover(db, id.ali, GUN)).toBe(id.vekil);
      await pool.query(`UPDATE delegations SET iptal_zamani = now() WHERE id = $1`, [vekalet]);
      await pool.query(`DELETE FROM leave_requests WHERE id = $1`, [izin]);
      expect(await resolveApprover(db, id.ali, GUN)).toBe(id.lider);
    });
  });

  describe("saha bildirimi", () => {
    it("onay kuyruğunda doğrudan yöneticiye düşer; üst yönetici kuyrukta görmez ama karar verebilir", async () => {
      const lider = (await call("lider", "GET", "/field-days?bekleyen=true")).json();
      expect(lider.saha_gunleri).toHaveLength(1);
      expect(lider.saha_gunleri[0]).toMatchObject({ id: saha, durum: "BEKLIYOR", not_metni: "Kurulum", karar_verebilir: true, calisan: { crm_personel_id: "ali" } });
      expect((await call("mudur", "GET", "/field-days?bekleyen=true")).json().saha_gunleri).toEqual([]);
      const liste = (await call("mudur", "GET", `/field-days?from=${GUN}&to=${GUN}`)).json();
      expect(liste.saha_gunleri[0].karar_verebilir).toBe(true);
    });

    it("bekleyen bildirim ekip arkadaşına görünmez; kendi ve başka ekipten karar verilemez", async () => {
      expect((await call("ayse", "GET", `/field-days?from=${GUN}&to=${GUN}`)).json().saha_gunleri).toEqual([]);
      const kendi = (await call("ali", "GET", `/field-days?from=${GUN}&to=${GUN}`)).json().saha_gunleri;
      expect(kendi).toHaveLength(1);
      expect(kendi[0].karar_verebilir).toBe(false);
      expect((await call("ali", "POST", `/field-days/${saha}/decision`, { karar: "ONAYLA" })).statusCode).toBe(403);
      expect((await call("can", "POST", `/field-days/${saha}/decision`, { karar: "ONAYLA" })).statusCode).toBe(403);
      expect((await call("lider", "POST", `/field-days/${randomUUID()}/decision`, { karar: "ONAYLA" })).statusCode).toBe(404);
    });

    it("ret gerekçe ister; onay günü takvime işler, denetime yazar, ikinci karar 409", async () => {
      expect((await call("lider", "POST", `/field-days/${saha}/decision`, { karar: "REDDET" })).statusCode).toBe(400);
      const res = await call("lider", "POST", `/field-days/${saha}/decision`, { karar: "ONAYLA", gerekce: "Tamam" });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ id: saha, durum: "ONAYLANDI", onaylayan: id.lider });
      expect((await call("mudur", "POST", `/field-days/${saha}/decision`, { karar: "REDDET", gerekce: "x" })).statusCode).toBe(409);
      const { rows: [f] } = await pool.query(`SELECT durum, karar_gerekcesi FROM field_days WHERE id = $1`, [saha]);
      expect(f).toEqual({ durum: "ONAYLANDI", karar_gerekcesi: "Tamam" });
      const { rows: q } = await pool.query(`SELECT is_gunu::text FROM recompute_queue WHERE employee_id = $1`, [id.ali]);
      expect(q.map((r) => r.is_gunu)).toEqual([GUN]);
      const { rows: a } = await pool.query(`SELECT islem, yapan FROM audit_log WHERE hedef = $1`, [`field_day:${saha}`]);
      expect(a).toEqual([{ islem: "SAHA_ONAY", yapan: id.lider }]);
      // Onaylandıktan sonra ekip arkadaşı yalnızca "sahada" bilgisini görür.
      const ayse = (await call("ayse", "GET", `/field-days?from=${GUN}&to=${GUN}`)).json().saha_gunleri;
      expect(ayse).toEqual([expect.objectContaining({ id: saha, durum: null, crm_musteri_id: null, not_metni: null, karar_verebilir: false })]);
    });
  });
});
