/**
 * Testler için RFC 3161 zaman damgası sunucusu: openssl ts ile yanıt üretir (geçici kök + TSA sertifikası,
 * P-256). openssl yoksa `null` döner (testler atlanır).
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface TestTsa {
  url: string;
  /** Kök sertifika (PEM). */
  caPem: string;
  /** Gelen istek sayısı. */
  istek: () => number;
  /** true iken 503 döner (ulaşılamayan TSA). */
  bozuk: (b: boolean) => void;
  close: () => Promise<void>;
}

export function hasOpenssl(): boolean {
  try {
    execFileSync("openssl", ["version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

export async function startTestTsa(): Promise<TestTsa> {
  const dir = mkdtempSync(join(tmpdir(), "gtts-tsa-"));
  const ssl = (...args: string[]) => execFileSync("openssl", args, { cwd: dir, stdio: "pipe" });
  const ec = ["-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes"];
  ssl("req", "-x509", ...ec, "-keyout", "ca.key", "-out", "ca.crt", "-subj", "/CN=SyncHUB Test TSA Kok", "-days", "2",
    "-addext", "basicConstraints=critical,CA:TRUE", "-addext", "keyUsage=critical,keyCertSign");
  ssl("req", ...ec, "-keyout", "tsa.key", "-out", "tsa.csr", "-subj", "/CN=SyncHUB Test TSA");
  writeFileSync(join(dir, "ext.cnf"), "extendedKeyUsage=critical,timeStamping\nkeyUsage=critical,digitalSignature\n");
  ssl("x509", "-req", "-in", "tsa.csr", "-CA", "ca.crt", "-CAkey", "ca.key", "-CAcreateserial", "-out", "tsa.crt", "-days", "2", "-extfile", "ext.cnf");
  writeFileSync(join(dir, "serial"), "01\n");
  writeFileSync(
    join(dir, "ts.cnf"),
    `[ tsa ]
default_tsa = t
[ t ]
dir = ${dir}
serial = $dir/serial
crypto_device = builtin
signer_cert = $dir/tsa.crt
certs = $dir/tsa.crt
signer_key = $dir/tsa.key
signer_digest = sha256
default_policy = 1.2.3.4.1
digests = sha256
accuracy = secs:1
ordering = no
tsa_name = no
ess_cert_id_chain = no
ess_cert_id_alg = sha256
`,
  );
  let n = 0;
  let down = false;
  const server = createServer((req, res) => {
    const parts: Buffer[] = [];
    req.on("data", (c: Buffer) => parts.push(c));
    req.on("end", () => {
      n++;
      if (down) {
        res.writeHead(503).end();
        return;
      }
      const q = join(dir, `q${n}.tsq`);
      const r = join(dir, `r${n}.tsr`);
      writeFileSync(q, Buffer.concat(parts));
      try {
        ssl("ts", "-reply", "-config", join(dir, "ts.cnf"), "-queryfile", q, "-out", r);
        res.writeHead(200, { "content-type": "application/timestamp-reply" }).end(readFileSync(r));
      } catch (err) {
        res.writeHead(500).end(String(err));
      }
    });
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const port = (server.address() as { port: number }).port;
  return {
    url: `http://127.0.0.1:${port}/tsa`,
    caPem: readFileSync(join(dir, "ca.crt"), "utf8"),
    istek: () => n,
    bozuk: (b) => {
      down = b;
    },
    close: async () => {
      await new Promise<void>((ok) => server.close(() => ok()));
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
