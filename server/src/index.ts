import { buildApp } from "./app.js";
import { loadConfig } from "./config.js";
import { createDb, createPool } from "./db/client.js";
import { readFile } from "node:fs/promises";
import { remoteJwks } from "./auth/user-token.js";
import { loadDeviceCa } from "./auth/device-ca.js";
import { scheduleDailyCompute } from "./jobs/daily-compute.js";

const config = loadConfig();
const pool = createPool(config.DATABASE_URL);
const db = createDb(pool);
const userAuth =
  config.CRM_JWKS_URL && config.CRM_ISSUER
    ? {
        getKey: remoteJwks(config.CRM_JWKS_URL),
        issuer: config.CRM_ISSUER,
        audience: config.CRM_AUDIENCE,
        syncClientId: config.CRM_SYNC_CLIENT_ID,
      }
    : null;
const agentAuth =
  userAuth && config.DEVICE_CA_CERT_FILE && config.DEVICE_CA_KEY_FILE && config.CLIENT_CERT_HEADER
    ? {
        ca: await loadDeviceCa(
          await readFile(config.DEVICE_CA_CERT_FILE, "utf8"),
          await readFile(config.DEVICE_CA_KEY_FILE, "utf8"),
        ),
        clientCertHeader: config.CLIENT_CERT_HEADER,
        token: userAuth,
      }
    : null;
const app = await buildApp(db, { logger: { level: config.LOG_LEVEL } }, { userAuth, agentAuth });
if (!userAuth) app.log.warn("CRM_JWKS_URL tanımlı değil: CRM uç noktaları 503 döner");
if (!agentAuth) app.log.warn("Cihaz CA'sı ya da CLIENT_CERT_HEADER tanımlı değil: ajan uç noktaları 503 döner");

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
