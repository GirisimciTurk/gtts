/**
 * Ajan güncellemesi: Windows ajanı yeni sürümü /agent/config yanıtından öğrenir, MSI'ı indirir, SHA-256
 * özetini doğrular ve sessiz kurulumla kendini günceller. Linux'ta güncelleme paket deposundan gelir
 * (apt, pacman). Sürüm bilgisi paket deposundaki `windows/surum.json` dosyasıdır; dosyayı paketlerle
 * birlikte depo yayın betiği yazar (deploy/depo-yayinla.sh).
 *
 *   { "surum": "0.1.523", "dosya": "gtts-agent.msi", "sha256": "<64 hex>" }
 */
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";

const Manifest = z.object({
  surum: z.string().regex(/^\d+\.\d+\.\d+$/),
  dosya: z.string().regex(/^[A-Za-z0-9._-]+\.msi$/),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
});
export type AgentUpdate = { surum: string; yol: string; sha256: string };

/** `/agent/config` yanıtındaki güncelleme: depo URL'i sunucunun kök adresine göre (Caddy /depo/ sunar). */
export class UpdateManifest {
  private cache: { mtimeMs: number; value: AgentUpdate | null } | null = null;

  constructor(
    private readonly dir: string,
    private readonly log?: { warn: (o: object, m: string) => void },
  ) {}

  /** Is the signed Linux repository (apt, pacman) published: its public key sits at the root. */
  linux(): Promise<boolean> {
    return stat(join(this.dir, "gtts.asc")).then((s) => s.isFile(), () => false);
  }

  /**
   * Windows için en son sürüm; dosya yoksa ya da bozuksa null. Her çağrıda yalnızca dosyanın değişme
   * zamanına bakılır (ajan saatte bir sorar); içerik değiştiyse yeniden okunur.
   */
  async windows(): Promise<AgentUpdate | null> {
    const path = join(this.dir, "windows", "surum.json");
    try {
      const st = await stat(path);
      if (this.cache?.mtimeMs === st.mtimeMs) return this.cache.value;
      const m = Manifest.safeParse(JSON.parse(await readFile(path, "utf8")));
      if (!m.success) this.log?.warn({ path, hata: m.error.message }, "ajan sürüm dosyası geçersiz; güncelleme duyurulmuyor");
      const value = m.success ? { surum: m.data.surum, yol: `/depo/windows/${m.data.dosya}`, sha256: m.data.sha256 } : null;
      this.cache = { mtimeMs: st.mtimeMs, value };
      return value;
    } catch {
      this.cache = { mtimeMs: -1, value: null };
      return null;
    }
  }
}

/** "gtts-agent/0.1.523" → "0.1.523"; tanınmazsa null. */
export function agentVersionFromUserAgent(ua: string | undefined): string | null {
  const m = ua?.match(/^gtts-agent\/(\d+\.\d+\.\d+)(?:\s|$)/);
  return m ? m[1]! : null;
}
