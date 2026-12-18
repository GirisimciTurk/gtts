import { buildApp } from "./app.js";
import { loadConfig } from "./config.js";
import { createDb, createPool } from "./db/client.js";
import { requireExplicitCompany } from "./db/company.js";
import { readFile } from "node:fs/promises";
import { remoteJwks } from "./auth/user-token.js";
import { loadDeviceCa } from "./auth/device-ca.js";
import { scheduleDailyCompute } from "./jobs/daily-compute.js";
import { scheduleHealthChecks, ScannerWatch } from "./jobs/system-health.js";
import { FsStore, S3Store, type ObjectStore } from "./attachments/store.js";
import { ClamdScanner, noScanner } from "./attachments/scanner.js";
import { UpdateManifest } from "./agent/update-manifest.js";
import { SmtpMailer } from "./jobs/email-digest.js";
import { httpSender } from "./jobs/report-delivery.js";
import { scheduleTaskSync } from "./jobs/task-sync.js";
import { parseCertificates } from "./evidence/tsa.js";

const config = loadConfig();
requireExplicitCompany();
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
const secret = async (file: string) => (await readFile(file, "utf8")).trim();
let store: ObjectStore | null = null;
if (config.ATTACHMENT_STORE === "fs") store = new FsStore(config.ATTACHMENT_DIR!);
if (config.ATTACHMENT_STORE === "s3") {
  store = new S3Store({
    endpoint: config.S3_ENDPOINT!,
    region: config.S3_REGION,
    bucket: config.S3_BUCKET!,
    accessKeyId: await secret(config.S3_ACCESS_KEY_FILE!),
    secretAccessKey: await secret(config.S3_SECRET_KEY_FILE!),
  });
}
let specialKey: Buffer | null = null;
if (config.SPECIAL_KEY_FILE) {
  specialKey = Buffer.from(await secret(config.SPECIAL_KEY_FILE), "base64");
  if (specialKey.length !== 32) throw new Error("SPECIAL_KEY_FILE 32 baytlık base64 anahtar içermeli");
}
const attachments = store
  ? { store, scanner: config.ATTACHMENT_SCAN === "yok" ? noScanner : new ClamdScanner(config.CLAMAV_HOST, config.CLAMAV_PORT), specialKey }
  : null;
const ekypHookSecret = config.EKYP_HOOK_SECRET_FILE ? await secret(config.EKYP_HOOK_SECRET_FILE) : null;
if (ekypHookSecret !== null && ekypHookSecret.length < 32) throw new Error("EKYP_HOOK_SECRET_FILE en az 32 karakterlik bir anahtar içermeli");
const app = await buildApp(
  db,
  { logger: { level: config.LOG_LEVEL } },
  {
    userAuth, agentAuth, attachments, reportDeliveryAllowPrivate: config.REPORT_DELIVERY_ALLOW_PRIVATE, ekypHookSecret,
    webPanelUrl: config.WEB_PANEL_URL ?? null,
    attachmentQuotaBytes: config.ATTACHMENT_QUOTA_GB * 1024 ** 3,
    agentUpdates: config.AGENT_UPDATE_DIR ? new UpdateManifest(config.AGENT_UPDATE_DIR) : null,
    readiness: { alarmEmail: !!config.SMTP_HOST && config.ALARM_EMAIL.length > 0, backupExpected: config.BACKUP_EXPECTED },
    evidence: {
      tsa: !!config.TSA_URL,
      trusted: config.TSA_CA_FILE ? parseCertificates(await readFile(config.TSA_CA_FILE, "utf8")) : [],
    },
  },
);
if (!userAuth) app.log.warn("CRM_JWKS_URL tanımlı değil: CRM uç noktaları 503 döner");
if (!agentAuth) app.log.warn("Cihaz CA'sı ya da CLIENT_CERT_HEADER tanımlı değil: ajan uç noktaları 503 döner");
if (!attachments) app.log.warn("ATTACHMENT_STORE tanımlı değil: ek uç noktaları 503 döner");
else if (config.ATTACHMENT_SCAN === "yok") app.log.warn("Virüs taraması kapalı (ATTACHMENT_SCAN=yok): yalnızca geliştirme için");

const mailer = config.SMTP_HOST
  ? await SmtpMailer.create({
      host: config.SMTP_HOST,
      port: config.SMTP_PORT,
      tls: config.SMTP_TLS,
      user: config.SMTP_USER,
      passwordFile: config.SMTP_PASSWORD_FILE,
      from: config.SMTP_FROM!,
    })
  : null;
if (!ekypHookSecret) app.log.warn("EKYP_HOOK_SECRET_FILE tanımlı değil: /hooks/ekyp 503 döner");
if (!mailer) app.log.warn("SMTP_HOST tanımlı değil: bildirim özet e-postaları gönderilmez");
if (!config.TSA_URL) app.log.warn("TSA_URL tanımlı değil: günlük mühürler zaman damgasız kalır");
if (config.REPORT_DELIVERY_ALLOW_PRIVATE) app.log.warn("Rapor gönderimi özel ağ adreslerine ve http'ye izin veriyor (REPORT_DELIVERY_ALLOW_PRIVATE): yalnızca geliştirme için");

const stopJobs = config.JOBS_ENABLED
  ? scheduleDailyCompute(
      db, config.JOB_INTERVAL_SEC * 1000, app.log, store, mailer, httpSender({ allowPrivate: config.REPORT_DELIVERY_ALLOW_PRIVATE }),
      config.TSA_URL ? { url: config.TSA_URL } : null,
    )
  : async () => {};
// verimx7 task sync: queued changes go to EKYP every 10 seconds.
const stopTaskSync = config.JOBS_ENABLED && config.EKYP_API_URL && ekypHookSecret
  ? scheduleTaskSync(db, { url: config.EKYP_API_URL, secret: ekypHookSecret }, 10_000, app.log)
  : async () => {};
if (config.JOBS_ENABLED && !config.EKYP_API_URL !== !ekypHookSecret) app.log.warn("EKYP_API_URL ya da EKYP_HOOK_SECRET_FILE tanımlı değil: görev değişiklikleri verimx7'ye gönderilmez");
// Ofis alarmı 15 dakikalık sessizliği arar: dakikada bir denetlenir.
const stopHealth = config.JOBS_ENABLED
  ? scheduleHealthChecks(db, 60_000, app.log, {
      quotaBytes: config.ATTACHMENT_QUOTA_GB * 1024 ** 3,
      mailer,
      recipients: config.ALARM_EMAIL,
      backupExpectedSince: config.BACKUP_EXPECTED ? new Date() : null,
      scanner: attachments?.scanner instanceof ClamdScanner ? new ScannerWatch(attachments.scanner, new Date()) : null,
    })
  : async () => {};
if (config.JOBS_ENABLED && (!mailer || !config.ALARM_EMAIL.length)) {
  app.log.warn("SMTP_HOST ya da ALARM_EMAIL tanımlı değil: sistem alarmları e-postayla gönderilmez (GET /admin/health'te görünür)");
}

const shutdown = async () => {
  await stopJobs();
  await stopTaskSync();
  await stopHealth();
  await app.close();
  await pool.end();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
// Yakalanmamış hatalar günlüğe ve hata kaydına (Sistem → Hatalar) gider. İstisnadan sonra süreç kapanır
// (kayıt önce yazılır); Docker yeniden başlatır.
process.on("unhandledRejection", (err) => app.log.error({ err }, "yakalanmamış söz reddi"));
process.on("uncaughtException", (err) => {
  app.log.fatal({ err }, "yakalanmamış istisna");
  setTimeout(() => process.exit(1), 5000).unref();
  void app.close().finally(() => process.exit(1));
});

await app.listen({ host: config.HOST, port: config.PORT });
