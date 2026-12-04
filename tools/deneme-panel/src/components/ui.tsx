import { ChevronLeft, ChevronRight, Inbox, Lock, RefreshCw, TriangleAlert } from "lucide-react";
import type { ReactNode } from "react";
import type { ApiError, Loaded } from "../api";
import { basHarfler, bugun, gunEkle, tarihUzun } from "../format";

export function cx(...c: (string | false | null | undefined)[]): string {
  return c.filter(Boolean).join(" ");
}

export function Card({ children, className, title, action }: { children: ReactNode; className?: string; title?: ReactNode; action?: ReactNode }) {
  return (
    <section className={cx("rounded-xl bg-surface ring-1 ring-black/5 shadow-sm dark:ring-white/10", className)}>
      {(title || action) && (
        <header className="flex items-center justify-between gap-3 border-b border-hairline px-5 py-3">
          <h2 className="text-sm font-semibold">{title}</h2>
          {action}
        </header>
      )}
      <div className="p-5">{children}</div>
    </section>
  );
}

export function PageHeader({ title, description, children }: { title: string; description?: string; children?: ReactNode }) {
  return (
    <div className="mb-6 flex flex-wrap items-end justify-between gap-4">
      <div>
        <h1 className="text-xl font-semibold tracking-tight">{title}</h1>
        {description && <p className="mt-1 max-w-2xl text-sm text-ink-2">{description}</p>}
      </div>
      {children && <div className="flex flex-wrap items-center gap-2">{children}</div>}
    </div>
  );
}

export function Stat({ label, value, hint, tone }: { label: string; value: ReactNode; hint?: ReactNode; tone?: "warning" | "critical" }) {
  return (
    <div className="rounded-xl bg-surface p-4 ring-1 ring-black/5 shadow-sm dark:ring-white/10">
      <div className="text-xs font-medium text-ink-2">{label}</div>
      <div className="mt-1.5 text-2xl font-semibold tracking-tight">{value}</div>
      {hint && (
        <div className={cx("mt-1 text-xs", tone === "warning" ? "text-warning-ink" : tone === "critical" ? "text-critical-ink" : "text-ink-2")}>{hint}</div>
      )}
    </div>
  );
}

const TONES = {
  good: "bg-good/12 text-good-ink",
  warning: "bg-warning/18 text-warning-ink",
  critical: "bg-critical/12 text-critical-ink",
  info: "bg-accent/12 text-accent",
  neutral: "bg-ink-2/12 text-ink-2",
} as const;
export type Tone = keyof typeof TONES;

/** Durum rozeti: renk tek başına anlam taşımaz, her zaman simge ve etiketle. */
export function Badge({ tone, icon, children }: { tone: Tone; icon?: ReactNode; children: ReactNode }) {
  return (
    <span className={cx("inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium whitespace-nowrap", TONES[tone])}>
      {icon}
      {children}
    </span>
  );
}

export function Button({ children, onClick, variant = "secondary", type = "button", disabled }: {
  children: ReactNode;
  onClick?: () => void;
  variant?: "primary" | "secondary" | "ghost";
  type?: "button" | "submit";
  disabled?: boolean;
}) {
  return (
    <button
      type={type}
      onClick={onClick}
      disabled={disabled}
      className={cx(
        "inline-flex h-9 items-center justify-center gap-1.5 rounded-lg px-3 text-sm font-medium transition-colors disabled:opacity-50",
        variant === "primary" && "bg-accent text-white hover:opacity-90",
        variant === "secondary" && "bg-surface ring-1 ring-black/10 hover:bg-ink/5 dark:ring-white/15",
        variant === "ghost" && "text-ink-2 hover:bg-ink/5 hover:text-ink",
      )}
    >
      {children}
    </button>
  );
}

export function Segmented<T extends string>({ value, options, onChange }: { value: T; options: { value: T; label: string }[]; onChange: (v: T) => void }) {
  return (
    <div className="inline-flex h-9 items-center rounded-lg bg-ink/5 p-1">
      {options.map((o) => (
        <button
          key={o.value}
          onClick={() => onChange(o.value)}
          className={cx("h-7 rounded-md px-3 text-sm", o.value === value ? "bg-surface font-medium shadow-sm" : "text-ink-2 hover:text-ink")}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

/** Gün seçici: önceki / sonraki gün, bugün ve takvim. */
export function DateNav({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const today = bugun();
  return (
    <div className="flex items-center gap-2">
      <div className="inline-flex h-9 items-center rounded-lg bg-surface ring-1 ring-black/10 dark:ring-white/15">
        <button aria-label="Önceki gün" className="grid h-9 w-9 place-items-center text-ink-2 hover:text-ink" onClick={() => onChange(gunEkle(value, -1))}>
          <ChevronLeft size={16} />
        </button>
        <label className="relative cursor-pointer px-1 text-sm font-medium">
          {tarihUzun(value)}
          <input
            type="date"
            value={value}
            max={today}
            onChange={(e) => e.target.value && onChange(e.target.value)}
            className="absolute inset-0 cursor-pointer opacity-0"
          />
        </label>
        <button
          aria-label="Sonraki gün"
          disabled={value >= today}
          className="grid h-9 w-9 place-items-center text-ink-2 hover:text-ink disabled:opacity-30"
          onClick={() => onChange(gunEkle(value, 1))}
        >
          <ChevronRight size={16} />
        </button>
      </div>
      {value !== today && (
        <Button variant="ghost" onClick={() => onChange(today)}>
          Bugün
        </Button>
      )}
    </div>
  );
}

export function RefreshButton({ onClick, loading }: { onClick: () => void; loading?: boolean }) {
  return (
    <Button variant="secondary" onClick={onClick}>
      <RefreshCw size={14} className={loading ? "animate-spin" : undefined} />
      Yenile
    </Button>
  );
}

export function Empty({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="flex flex-col items-center justify-center px-6 py-12 text-center">
      <div className="grid h-10 w-10 place-items-center rounded-full bg-ink/5 text-ink-2">
        <Inbox size={18} />
      </div>
      <div className="mt-3 text-sm font-medium">{title}</div>
      {children && <div className="mt-1 max-w-sm text-sm text-ink-2">{children}</div>}
    </div>
  );
}

export function ErrorState({ error }: { error: ApiError }) {
  const yetki = error.status === 403;
  return (
    <div className="flex flex-col items-center justify-center rounded-xl bg-surface px-6 py-12 text-center ring-1 ring-black/5 dark:ring-white/10">
      <div className={cx("grid h-10 w-10 place-items-center rounded-full", yetki ? "bg-ink/5 text-ink-2" : "bg-critical/12 text-critical-ink")}>
        {yetki ? <Lock size={18} /> : <TriangleAlert size={18} />}
      </div>
      <div className="mt-3 text-sm font-medium">{yetki ? "Bu ekranı görme yetkin yok" : "Veri alınamadı"}</div>
      <div className="mt-1 max-w-md text-sm text-ink-2">{error.message}</div>
    </div>
  );
}

export function Skeleton({ className }: { className?: string }) {
  return <div className={cx("animate-pulse rounded-lg bg-ink/8", className)} />;
}

/** Yükleniyor / hata / veri: sayfaların ortak sarmalayıcısı. */
export function Async<T>({ state, children, skeleton }: { state: Loaded<T>; children: (data: T) => ReactNode; skeleton?: ReactNode }) {
  if (state.error) return <ErrorState error={state.error} />;
  if (state.data === null) return <>{skeleton ?? <Skeleton className="h-64" />}</>;
  return <>{children(state.data)}</>;
}

export function Table({ head, children, className }: { head: ReactNode[]; children: ReactNode; className?: string }) {
  return (
    <div className={cx("overflow-x-auto", className)}>
      <table className="w-full text-sm">
        <thead>
          <tr className="border-b border-hairline text-left text-xs text-ink-2">
            {head.map((h, i) => (
              <th key={i} className="px-3 py-2.5 font-medium whitespace-nowrap first:pl-0 last:pr-0">
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-hairline">{children}</tbody>
      </table>
    </div>
  );
}

export function Td({ children, className }: { children?: ReactNode; className?: string }) {
  return <td className={cx("px-3 py-2.5 align-middle first:pl-0 last:pr-0", className)}>{children}</td>;
}

export function Avatar({ name, size = 36 }: { name: string; size?: number }) {
  const initials = basHarfler(name);
  return (
    <div
      className="grid shrink-0 place-items-center rounded-full bg-accent/12 font-semibold text-accent"
      style={{ width: size, height: size, fontSize: size * 0.36 }}
    >
      {initials}
    </div>
  );
}

/** İnce ölçer: doluluk oranı (0–1+), iz aynı rengin açık tonu. */
export function Meter({ value, tone = "accent" }: { value: number; tone?: "accent" | "warning" | "critical" }) {
  const color = tone === "critical" ? "bg-critical" : tone === "warning" ? "bg-warning" : "bg-accent";
  const track = tone === "critical" ? "bg-critical/15" : tone === "warning" ? "bg-warning/20" : "bg-accent/15";
  return (
    <div className={cx("h-1.5 w-full overflow-hidden rounded-full", track)}>
      <div className={cx("h-full rounded-full", color)} style={{ width: `${Math.min(100, Math.max(0, value * 100))}%` }} />
    </div>
  );
}
