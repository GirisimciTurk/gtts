import { buildApp } from "./app.js";
import { loadConfig } from "./config.js";
import { createDb, createPool } from "./db/client.js";
import { remoteJwks } from "./auth/user-token.js";
import { scheduleDailyCompute } from "./jobs/daily-compute.js";

const config = loadConfig();
const pool = createPool(config.DATABASE_URL);
const db = createDb(pool);
const userAuth =
  config.CRM_JWKS_URL && config.CRM_ISSUER
    ? { getKey: remoteJwks(config.CRM_JWKS_URL), issuer: config.CRM_ISSUER, audience: config.CRM_AUDIENCE }
    : null;
const app = await buildApp(db, { logger: { level: config.LOG_LEVEL } }, { userAuth });
if (!userAuth) app.log.warn("CRM_JWKS_URL tanımlı değil: CRM uç noktaları 503 döner");

const stopJobs = config.JOBS_ENABLED
  ? scheduleDailyCompute(db, config.JOB_INTERVAL_SEC * 1000, app.log)
  : async () => {};

const shutdown = async () => {
  await stopJobs();
  await app.close();
  await pool.end();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

await app.listen({ host: config.HOST, port: config.PORT });
