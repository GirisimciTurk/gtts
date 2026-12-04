import type { MyWeekResponse, TimelineEntry } from "@gtts/api";
import { useState, type ReactNode } from "react";
import { KATEGORILER, gunAdi, saat, saatKisa, sure, tarihKisa } from "../format";

/** İmlece yapışan ipucu kutusu (grafiklerin üzerindeki katman). */
function Tooltip({ x, y, children }: { x: number; y: number; children: ReactNode }) {
  return (
    <div
      className="pointer-events-none fixed z-50 min-w-40 -translate-x-1/2 -translate-y-full rounded-lg bg-surface px-3 py-2 text-xs shadow-lg ring-1 ring-black/10 dark:ring-white/15"
      style={{ left: x, top: y - 10 }}
    >
      {children}
    </div>
  );
}

function Swatch({ color }: { color: string }) {
  return <span className="inline-block h-2.5 w-2.5 shrink-0 rounded-sm" style={{ background: color }} />;
}

/**
 * Günün akışı: her kategori ayrı şerit (konum kimliği taşır, renk destekler), yatay eksen günün saati.
 * Aralıklar arasında 2 px yüzey boşluğu; üzerine gelince kategori, saat aralığı ve süre.
 */
export function DayTimeline({ entries }: { entries: TimelineEntry[] }) {
  const [hover, setHover] = useState<{ x: number; y: number; e: TimelineEntry } | null>(null);
  const starts = entries.map((e) => new Date(e.baslangic).getTime());
  const ends = entries.map((e) => new Date(e.bitis).getTime());
  const hour = 3_600_000;
  const from = Math.floor(Math.min(...starts) / hour) * hour;
  const to = Math.max(Math.ceil(Math.max(...ends) / hour) * hour, from + 4 * hour);
  const span = to - from;
  const pct = (t: number) => ((t - from) / span) * 100;

  const step = span > 12 * hour ? 2 : 1;
  const ticks: number[] = [];
  for (let t = from; t <= to; t += step * hour) ticks.push(t);

  const lanes = KATEGORILER.map((k) => {
    const items = entries.filter((e) => e.kategori === k.id);
    const total = items.reduce((s, e) => s + (new Date(e.bitis).getTime() - new Date(e.baslangic).getTime()) / 1000, 0);
    return { ...k, items, total };
  }).filter((l) => l.items.length > 0);

  return (
    <div className="relative">
      <div className="grid grid-cols-[12rem_1fr] gap-x-4">
        <div />
        <div className="relative mb-2 h-4 text-[11px] text-ink-2 tabular">
          {ticks.map((t) => (
            <span key={t} className="absolute -translate-x-1/2" style={{ left: `${pct(t)}%` }}>
              {new Date(t).toLocaleTimeString("tr-TR", { hour: "2-digit", minute: "2-digit" })}
            </span>
          ))}
        </div>
        {lanes.map((l) => (
          <Lane key={l.id} label={l.ad} color={l.renk} total={l.total}>
            {ticks.map((t) => (
              <div key={t} className="absolute top-0 bottom-0 w-px bg-hairline" style={{ left: `${pct(t)}%` }} />
            ))}
            {l.items.map((e) => {
              const left = pct(new Date(e.baslangic).getTime());
              const width = pct(new Date(e.bitis).getTime()) - left;
              return (
                <div
                  key={e.baslangic}
                  className="absolute top-1.5 bottom-1.5 cursor-default rounded-[4px] transition-opacity hover:opacity-80"
                  style={{
                    left: `calc(${left}% + 1px)`,
                    width: `max(calc(${width}% - 2px), 3px)`,
                    background: l.renk,
                  }}
                  onMouseMove={(ev) => setHover({ x: ev.clientX, y: ev.clientY, e })}
                  onMouseLeave={() => setHover(null)}
                />
              );
            })}
          </Lane>
        ))}
      </div>
      {hover && (
        <Tooltip x={hover.x} y={hover.y}>
          <div className="flex items-center gap-2 font-medium">
            <Swatch color={KATEGORILER.find((k) => k.id === hover.e.kategori)!.renk} />
            {KATEGORILER.find((k) => k.id === hover.e.kategori)!.ad}
          </div>
          <div className="mt-1 text-ink-2 tabular">
            {saat(hover.e.baslangic)} – {saat(hover.e.bitis)} ·{" "}
            {sure((new Date(hover.e.bitis).getTime() - new Date(hover.e.baslangic).getTime()) / 1000)}
          </div>
        </Tooltip>
      )}
    </div>
  );
}

function Lane({ label, color, total, children }: { label: string; color: string; total: number; children: ReactNode }) {
  return (
    <>
      <div className="flex items-center gap-2 border-t border-hairline py-2 text-sm">
        <Swatch color={color} />
        <span className="truncate">{label}</span>
        <span className="ml-auto text-xs whitespace-nowrap text-ink-2 tabular">{sure(total)}</span>
      </div>
      <div className="relative h-10 border-t border-hairline">{children}</div>
    </>
  );
}

/**
 * Haftalık net çalışma (sütun) ve beklenen süre (yatay işaret). Tek eksen: saat. Sütun en fazla 24 px,
 * uçları 4 px yuvarlak, taban düz. Üzerine gelince günün ayrıntısı.
 */
export function WeekChart({ week }: { week: MyWeekResponse }) {
  const [hover, setHover] = useState<{ x: number; y: number; i: number } | null>(null);
  const days = week.gunler;
  const maxSn = Math.max(8 * 3600, ...days.map((d) => Math.max(d.net_calisma_sn, d.beklenen_sn)));
  const top = Math.ceil(maxSn / 3600 / 2) * 2 * 3600;
  const gridStep = top / 3600 > 10 ? 4 : 2;
  const grid: number[] = [];
  for (let h = 0; h <= top / 3600; h += gridStep) grid.push(h * 3600);
  const H = 220;
  const y = (sn: number) => H - (sn / top) * H;

  return (
    <div>
      <div className="mb-4 flex items-center gap-5 text-xs text-ink-2">
        <span className="flex items-center gap-2">
          <Swatch color="var(--cat-gorev)" /> Net çalışma
        </span>
        <span className="flex items-center gap-2">
          <span className="inline-block h-0.5 w-4 rounded bg-ink" /> Beklenen
        </span>
      </div>
      <div className="relative flex" style={{ height: H + 28 }}>
        <div className="relative w-10 shrink-0 text-[11px] text-ink-2 tabular" style={{ height: H }}>
          {grid.map((g) => (
            <span key={g} className="absolute right-2 -translate-y-1/2" style={{ top: y(g) }}>
              {g / 3600}
            </span>
          ))}
        </div>
        <div className="relative flex-1">
          {grid.map((g) => (
            <div key={g} className={`absolute right-0 left-0 h-px ${g === 0 ? "bg-axis" : "bg-hairline"}`} style={{ top: y(g) }} />
          ))}
          <div className="absolute inset-x-0 top-0 flex" style={{ height: H }}>
            {days.map((d, i) => (
              <div
                key={d.tarih}
                className="relative flex-1"
                onMouseMove={(ev) => setHover({ x: ev.clientX, y: ev.clientY, i })}
                onMouseLeave={() => setHover(null)}
              >
                {hover?.i === i && <div className="absolute inset-x-1 inset-y-0 rounded-md bg-ink/4" />}
                <div
                  className="absolute bottom-0 left-1/2 w-6 max-w-[60%] -translate-x-1/2 rounded-t-[4px]"
                  style={{ height: (d.net_calisma_sn / top) * H, background: "var(--cat-gorev)" }}
                />
                {d.beklenen_sn > 0 && (
                  <div className="absolute left-1/2 h-0.5 w-9 -translate-x-1/2 rounded bg-ink" style={{ top: y(d.beklenen_sn) - 1 }} />
                )}
              </div>
            ))}
          </div>
          <div className="absolute inset-x-0 flex text-[11px] text-ink-2" style={{ top: H + 8 }}>
            {days.map((d) => (
              <div key={d.tarih} className="flex-1 text-center">
                {gunAdi(d.tarih)}
              </div>
            ))}
          </div>
        </div>
      </div>
      <div className="mt-1 text-[11px] text-ink-2">Saat</div>
      {hover && days[hover.i] && (
        <Tooltip x={hover.x} y={hover.y}>
          <div className="font-medium">{tarihKisa(days[hover.i]!.tarih)}</div>
          <dl className="mt-1 grid grid-cols-[auto_auto] gap-x-4 gap-y-0.5 text-ink-2 tabular">
            <dt>Net çalışma</dt>
            <dd className="text-right text-ink">{sure(days[hover.i]!.net_calisma_sn)}</dd>
            <dt>Beklenen</dt>
            <dd className="text-right">{sure(days[hover.i]!.beklenen_sn)}</dd>
            <dt>Toplantı</dt>
            <dd className="text-right">{sure(days[hover.i]!.toplanti_sn)}</dd>
            <dt>Mola</dt>
            <dd className="text-right">{sure(days[hover.i]!.mola_sn)}</dd>
          </dl>
        </Tooltip>
      )}
      <span className="sr-only">Eksen {saatKisa(top)} kadar</span>
    </div>
  );
}
