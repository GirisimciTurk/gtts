import { buildApp } from "./app.js";
import { loadConfig } from "./config.js";
import { createDb, createPool } from "./db/client.js";

const config = loadConfig();
const pool = createPool(config.DATABASE_URL);
const app = await buildApp(createDb(pool), { logger: { level: config.LOG_LEVEL } });

const shutdown = async () => {
  await app.close();
  await pool.end();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

await app.listen({ host: config.HOST, port: config.PORT });
