/**
 * OpenAPI belgesini üretir ve `packages/api/openapi.json` dosyasına yazar.
 * CRM, mobil uygulama ve ajan istemcileri bu dosyadan üretilir.
 * Veritabanına bağlanmaz; yalnızca rota şemalarını okur.
 */
import { writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { buildApp } from "./app.js";
import type { Db } from "./db/client.js";

const OUT = fileURLToPath(new URL("../../packages/api/openapi.json", import.meta.url));

const app = await buildApp({} as Db, { logger: false });
await app.ready();
await writeFile(OUT, JSON.stringify(app.swagger(), null, 2) + "\n");
await app.close();
console.log(`yazıldı: ${OUT}`);
