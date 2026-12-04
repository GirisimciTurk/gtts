/**
 * Virüs taraması: ClamAV (clamd) INSTREAM protokolü. Şartname: "Her dosya kaydedilmeden önce ClamAV
 * ile taranır. Zararlı bulunan dosya karantinaya alınır ve yükleyene bildirilir." Tarayıcıya
 * ulaşılamazsa yükleme reddedilir (kapalı başarısızlık).
 */
import { connect } from "node:net";

export type ScanResult = { temiz: true } | { temiz: false; imza: string };

export interface Scanner {
  scan(data: Buffer): Promise<ScanResult>;
}

/** Sağlık denetiminin yokladığı tarayıcı: yanıt veriyorsa çözülür, vermiyorsa hatayla reddedilir. */
export interface Pingable {
  ping(): Promise<void>;
}

/** Yalnızca geliştirme ve testler için: tarama yapmaz. */
export const noScanner: Scanner = { scan: async () => ({ temiz: true }) };

const CHUNK = 64 * 1024;

export class ClamdScanner implements Scanner, Pingable {
  constructor(
    private readonly host: string,
    private readonly port: number,
    private readonly timeoutMs = 30_000,
  ) {}

  /** clamd ayakta ve imzaları yüklü mü: PING → PONG (5 sn içinde). */
  ping(timeoutMs = 5_000): Promise<void> {
    return new Promise((resolve, reject) => {
      const socket = connect({ host: this.host, port: this.port });
      const parts: Buffer[] = [];
      socket.setTimeout(timeoutMs, () => socket.destroy(new Error("ClamAV zaman aşımı")));
      socket.on("error", reject);
      socket.on("data", (d: Buffer) => parts.push(d));
      socket.on("end", () => {
        const reply = Buffer.concat(parts).toString("utf8").replace(/\0+$/, "").trim();
        if (reply === "PONG") resolve();
        else reject(new Error(`ClamAV PING yanıtı anlaşılamadı: ${reply}`));
      });
      socket.on("connect", () => socket.write("zPING\0"));
    });
  }

  scan(data: Buffer): Promise<ScanResult> {
    return new Promise((resolve, reject) => {
      const socket = connect({ host: this.host, port: this.port });
      const parts: Buffer[] = [];
      socket.setTimeout(this.timeoutMs, () => socket.destroy(new Error("ClamAV zaman aşımı")));
      socket.on("error", reject);
      socket.on("data", (d: Buffer) => parts.push(d));
      socket.on("end", () => {
        const reply = Buffer.concat(parts).toString("utf8").replace(/\0+$/, "").trim();
        if (/: OK$/.test(reply)) resolve({ temiz: true });
        else if (/ FOUND$/.test(reply)) resolve({ temiz: false, imza: reply.replace(/^.*?: /, "").replace(/ FOUND$/, "") });
        else reject(new Error(`ClamAV yanıtı anlaşılamadı: ${reply}`));
      });
      socket.on("connect", () => {
        socket.write("zINSTREAM\0");
        for (let i = 0; i < data.length; i += CHUNK) {
          const chunk = data.subarray(i, i + CHUNK);
          const len = Buffer.alloc(4);
          len.writeUInt32BE(chunk.length);
          socket.write(len);
          socket.write(chunk);
        }
        socket.write(Buffer.alloc(4));
      });
    });
  }
}
