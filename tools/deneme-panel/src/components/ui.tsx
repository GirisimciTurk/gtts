import { ChevronLeft, ChevronRight, Inbox, Info, Lock, RefreshCw, TriangleAlert, X } from "lucide-react";
import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { ApiError, Loaded } from "../api";
import { basHarfler, bugun, gunEkle, tarihUzun } from "../format";

export function cx(...c: (string | false | null | undefined)[]): string {
  return c.filter(Boolean).join(" ");
}

/**
 * Bilgilendirme "i" simgesi: dokununca ya da tıklayınca açıklama açılır, fareyle üzerine gelince de görünür. İkinci
 * tıklama, Esc ya da dışarı tıklama kapatır. Açıklama sayfanın gövdesine çizilir: tablo ya da kaydırma alanı kırpmaz.
 * `etiket` ekran okuyucunun duyduğu addır ("Bugünüm hakkında bilgi"); simge başlığın dışında durur, başlığın adına karışmaz.
 */
export function Bilgi({ children, etiket = "Bilgi" }: { children: ReactNode; etiket?: string }) {
  const [acik, setAcik] = useState<"fare" | "tik" | null>(null);
  const [konum, setKonum] = useState<{ top: number; left: number; genislik: number } | null>(null);
  const dugme = useRef<HTMLButtonElement>(null);
  const kutu = useRef<HTMLDivElement>(null);
  const id = useId();

  useLayoutEffect(() => {
    if (!acik) return setKonum(null);
    const yerlestir = () => {
      const r = dugme.current?.getBoundingClientRect();
      if (!r) return;
      const genislik = Math.min(320, window.innerWidth - 16);
      const left = Math.max(8, Math.min(r.left + r.width / 2 - genislik / 2, window.innerWidth - genislik - 8));
      const yukseklik = kutu.current?.offsetHeight ?? 0;
      const altta = r.bottom + 6;
      const top = altta + yukseklik > window.innerHeight - 8 && r.top - yukseklik - 6 > 8 ? r.top - yukseklik - 6 : altta;
      setKonum((k) => (k && k.top === top && k.left === left && k.genislik === genislik ? k : { top, left, genislik }));
    };
    yerlestir();
    window.addEventListener("scroll", yerlestir, true);
    window.addEventListener("resize", yerlestir);
    return () => {
      window.removeEventListener("scroll", yerlestir, true);
      window.removeEventListener("resize", yerlestir);
    };
  }, [acik, konum?.genislik]);

  useEffect(() => {
    if (!acik) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      setAcik(null);
    };
    const onDown = (e: PointerEvent) => {
      if (!dugme.current?.contains(e.target as Node) && !kutu.current?.contains(e.target as Node)) setAcik(null);
    };
    window.addEventListener("keydown", onKey, true);
    document.addEventListener("pointerdown", onDown);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      document.removeEventListener("pointerdown", onDown);
    };
  }, [acik]);

  return (
    <>
      <button
        ref={dugme}
        type="button"
        aria-label={etiket}
        aria-expanded={acik !== null}
        aria-controls={acik ? id : undefined}
        onClick={(e) => {
          e.stopPropagation();
          setAcik((a) => (a === "tik" ? null : "tik"));
        }}
        onKeyDown={(e) => e.stopPropagation()}
        onPointerEnter={(e) => e.pointerType === "mouse" && setAcik((a) => a ?? "fare")}
        onPointerLeave={(e) => e.pointerType === "mouse" && setAcik((a) => (a === "fare" ? null : a))}
        className={cx(
          "-m-1 inline-grid h-6 w-6 shrink-0 place-items-center rounded-full align-middle text-ink-2 outline-none hover:text-ink focus-visible:ring-2 focus-visible:ring-accent",
          acik && "text-accent hover:text-accent",
        )}
      >
        <Info size={14} aria-hidden />
      </button>
      {acik &&
        createPortal(
          <div
            ref={kutu}
            id={id}
            role="tooltip"
            style={{ top: konum?.top ?? -9999, left: konum?.left ?? -9999, width: konum?.genislik }}
            className="fixed z-50 space-y-1.5 rounded-lg bg-surface px-3 py-2.5 text-left text-[13px] leading-5 font-normal whitespace-normal text-ink shadow-lg ring-1 ring-black/10 dark:ring-white/15"
          >
            {children}
          </div>,
          document.body,
        )}
    </>
  );
}

export function Card({ children, className, title, action, bilgi }: { children: ReactNode; className?: string; title?: ReactNode; action?: ReactNode; bilgi?: ReactNode }) {
  return (
    <section className={cx("rounded-xl bg-surface ring-1 ring-black/5 shadow-sm dark:ring-white/10", className)}>
      {(title || action) && (
        <header className="flex items-center justify-between gap-3 border-b border-hairline px-5 py-3">
          <div className="flex min-w-0 items-center gap-1.5">
            <h2 className="text-sm font-semibold">{title}</h2>
            {bilgi && <Bilgi etiket={typeof title === "string" ? `${title} hakkında bilgi` : "Bilgi"}>{bilgi}</Bilgi>}
          </div>
          {action}
        </header>
      )}
      <div className="p-5">{children}</div>
    </section>
  );
}

export function PageHeader({ title, description, children, bilgi }: { title: string; description?: string; children?: ReactNode; bilgi?: ReactNode }) {
  return (
    <div className="mb-6 flex flex-wrap items-end justify-between gap-4">
      <div>
        <div className="flex items-center gap-2">
          <h1 className="text-xl font-semibold tracking-tight">{title}</h1>
          {bilgi && <Bilgi etiket={`${title} hakkında bilgi`}>{bilgi}</Bilgi>}
        </div>
        {description && <p className="mt-1 max-w-2xl text-sm text-ink-2">{description}</p>}
      </div>
      {children && <div className="flex flex-wrap items-center gap-2">{children}</div>}
    </div>
  );
}

export function Stat({ label, value, hint, tone, bilgi }: { label: string; value: ReactNode; hint?: ReactNode; tone?: "warning" | "critical"; bilgi?: ReactNode }) {
  return (
    <div className="rounded-xl bg-surface p-4 ring-1 ring-black/5 shadow-sm dark:ring-white/10">
      <div className="flex items-center gap-1.5 text-xs font-medium text-ink-2">
        <span>{label}</span>
        {bilgi && <Bilgi etiket={`${label} hakkında bilgi`}>{bilgi}</Bilgi>}
      </div>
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
  variant?: "primary" | "secondary" | "ghost" | "danger";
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
        variant === "danger" && "bg-critical text-white hover:opacity-90",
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
          type="button"
          aria-pressed={o.value === value}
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
        <button type="button" aria-label="Önceki gün" className="grid h-9 w-9 place-items-center text-ink-2 hover:text-ink" onClick={() => onChange(gunEkle(value, -1))}>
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
          type="button"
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

export function ErrorState({ error, onRetry }: { error: ApiError; onRetry?: () => void }) {
  const yetki = error.status === 403;
  return (
    <div className="flex flex-col items-center justify-center rounded-xl bg-surface px-6 py-12 text-center ring-1 ring-black/5 dark:ring-white/10">
      <div className={cx("grid h-10 w-10 place-items-center rounded-full", yetki ? "bg-ink/5 text-ink-2" : "bg-critical/12 text-critical-ink")}>
        {yetki ? <Lock size={18} /> : <TriangleAlert size={18} />}
      </div>
      <div className="mt-3 text-sm font-medium">{yetki ? "Bu ekranı görme yetkin yok" : "Veri alınamadı"}</div>
      <div className="mt-1 max-w-md text-sm text-ink-2">{error.message}</div>
      {onRetry && !yetki && (
        <div className="mt-4">
          <Button onClick={onRetry}>
            <RefreshCw size={14} /> Yeniden dene
          </Button>
        </div>
      )}
    </div>
  );
}

export function Skeleton({ className }: { className?: string }) {
  return <div className={cx("animate-pulse rounded-lg bg-ink/8", className)} />;
}

/** Yükleniyor / hata / veri: sayfaların ortak sarmalayıcısı. */
export function Async<T>({ state, children, skeleton }: { state: Loaded<T>; children: (data: T) => ReactNode; skeleton?: ReactNode }) {
  if (state.error) return <ErrorState error={state.error} onRetry={state.reload} />;
  if (state.data === null) return <>{skeleton ?? <Skeleton className="h-64" />}</>;
  return <>{children(state.data)}</>;
}

/** Dar ekranda yığılan tablo: her satır bir kart, hücreler alt alta (Td'nin `label`'ı başlık olarak görünür). */
const YIGIN =
  "max-sm:block max-sm:[&_tbody]:block max-sm:[&_tr]:block max-sm:[&_tr]:py-3 max-sm:[&_td]:block max-sm:[&_td]:px-0 max-sm:[&_td]:py-0.5 max-sm:[&_td]:text-left";

export function Table({ head, children, className, stack }: { head: ReactNode[]; children: ReactNode; className?: string; stack?: boolean }) {
  return (
    <div className={cx(stack ? "sm:overflow-x-auto" : "overflow-x-auto", className)}>
      <table className={cx("w-full text-sm", stack && YIGIN)}>
        <thead className={stack ? "max-sm:hidden" : undefined}>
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

/** Tıklanınca ayrıntı açan tablo satırı: klavyeyle de (Tab, Enter ya da boşluk) açılır. */
export function tiklanirSatir(onOpen: () => void) {
  return {
    tabIndex: 0,
    onClick: onOpen,
    onKeyDown: (e: ReactKeyboardEvent<HTMLElement>) => {
      if (e.target !== e.currentTarget || (e.key !== "Enter" && e.key !== " ")) return;
      e.preventDefault();
      onOpen();
    },
    className: "cursor-pointer outline-none hover:bg-ink/[0.03] focus-visible:bg-accent/8 focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-inset",
  };
}

export function Td({ children, className, label }: { children?: ReactNode; className?: string; label?: string }) {
  return (
    <td className={cx("px-3 py-2.5 align-middle first:pl-0 last:pr-0", className)}>
      {label && <span className="mr-1.5 text-xs text-ink-2 sm:hidden">{label}:</span>}
      {children}
    </td>
  );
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

// ---- Formlar ----

const CONTROL =
  "h-9 w-full rounded-lg bg-page px-3 text-base sm:text-sm ring-1 ring-black/10 outline-none focus:ring-2 focus:ring-accent disabled:opacity-60 dark:ring-white/15";

export function Field({ label, hint, children, className }: { label: string; hint?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <label className={cx("block space-y-1.5", className)}>
      <span className="text-sm font-medium">{label}</span>
      {children}
      {hint && <span className="block text-xs text-ink-2">{hint}</span>}
    </label>
  );
}

/**
 * Birden çok denetimden oluşan alan (gün çipleri, seçenek düğmeleri, onay kutusu ve saatler): etiket
 * <label> olmaz (tıklayınca ilk düğme seçilmesin); grup adı ekran okuyucuya aria-labelledby ile verilir.
 */
export function FieldGroup({ label, hint, children, className }: { label: string; hint?: ReactNode; children: ReactNode; className?: string }) {
  const id = useId();
  return (
    <div role="group" aria-labelledby={id} className={cx("space-y-1.5", className)}>
      <div id={id} className="text-sm font-medium">
        {label}
      </div>
      {children}
      {hint && <div className="text-xs text-ink-2">{hint}</div>}
    </div>
  );
}

export function Input(props: React.InputHTMLAttributes<HTMLInputElement>) {
  return <input {...props} className={cx(CONTROL, props.className)} />;
}

export function Textarea(props: React.TextareaHTMLAttributes<HTMLTextAreaElement>) {
  return (
    <textarea
      rows={2}
      {...props}
      className={cx(
        "w-full rounded-lg bg-page px-3 py-2 text-base ring-1 ring-black/10 outline-none focus:ring-2 focus:ring-accent disabled:opacity-60 sm:text-sm dark:ring-white/15",
        props.className,
      )}
    />
  );
}

export function Select({ value, onChange, options, disabled, placeholder }: {
  value: string;
  onChange: (v: string) => void;
  options: { value: string; label: string }[];
  disabled?: boolean;
  placeholder?: string;
}) {
  return (
    <select value={value} onChange={(e) => onChange(e.target.value)} disabled={disabled} className={cx(CONTROL, "pr-8")}>
      {placeholder !== undefined && <option value="">{placeholder}</option>}
      {options.map((o) => (
        <option key={o.value} value={o.value}>
          {o.label}
        </option>
      ))}
    </select>
  );
}

/** Seçilebilir çipler (çalışma günleri gibi). */
export function ChipToggle<T extends string | number>({ options, value, onChange, disabled }: {
  options: { value: T; label: string }[];
  value: T[];
  onChange: (v: T[]) => void;
  disabled?: boolean;
}) {
  return (
    <div className="flex flex-wrap gap-1.5">
      {options.map((o) => {
        const on = value.includes(o.value);
        return (
          <button
            key={String(o.value)}
            type="button"
            disabled={disabled}
            aria-pressed={on}
            onClick={() => onChange(on ? value.filter((v) => v !== o.value) : [...value, o.value])}
            className={cx(
              "h-8 min-w-11 rounded-lg px-2.5 text-sm transition-colors disabled:opacity-60",
              on ? "bg-accent text-white" : "bg-ink/5 text-ink-2 hover:text-ink",
            )}
          >
            {o.label}
          </button>
        );
      })}
    </div>
  );
}

export function Notice({ tone, children }: { tone: "critical" | "good" | "info"; children: ReactNode }) {
  return (
    <div
      className={cx(
        "rounded-lg px-3 py-2 text-sm",
        tone === "critical" && "bg-critical/10 text-critical-ink",
        tone === "good" && "bg-good/12 text-good-ink",
        tone === "info" && "bg-accent/10 text-ink",
      )}
    >
      {children}
    </div>
  );
}

/** Panel dışında son odaklanan öğe: panel kapanınca odak onu açan düğmeye döner. */
let sonOdakDisarida: HTMLElement | null = null;
document.addEventListener("focusin", (e) => {
  if (e.target instanceof HTMLElement && !e.target.closest("[role=dialog]")) sonOdakDisarida = e.target;
});

/**
 * Sağdan açılan düzenleme paneli. Açılınca başlığa (ya da içerikte autoFocus'lu alana) odaklanır, Tab
 * panel içinde döner, Esc kapatır; kapanınca odak paneli açan öğeye döner.
 */
export function Drawer({ open, onClose, title, subtitle, children }: {
  open: boolean;
  onClose: () => void;
  title: ReactNode;
  subtitle?: ReactNode;
  children: ReactNode;
}) {
  const baslikId = useId();
  const panel = useRef<HTMLElement>(null);
  const baslik = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") return onClose();
      if (e.key !== "Tab" || !panel.current) return;
      const odaklar = [
        ...panel.current.querySelectorAll<HTMLElement>(
          "a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex='-1'])",
        ),
      ];
      const ilk = odaklar[0];
      const son = odaklar[odaklar.length - 1];
      if (!ilk || !son) return;
      const icerde = panel.current.contains(document.activeElement);
      if (e.shiftKey && (!icerde || document.activeElement === ilk || document.activeElement === baslik.current)) {
        e.preventDefault();
        son.focus();
      } else if (!e.shiftKey && (!icerde || document.activeElement === son)) {
        e.preventDefault();
        ilk.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);
  useEffect(() => {
    if (!open) return;
    // İçerikteki autoFocus'lu alan bu noktada odağı almış olabilir: paneli açan öğe ayrıca izlenir.
    const onceki = sonOdakDisarida;
    if (!panel.current?.contains(document.activeElement)) baslik.current?.focus();
    return () => {
      if (onceki?.isConnected) onceki.focus();
    };
  }, [open]);
  if (!open) return null;
  // On the body: opened from the menu, the page's own layers would otherwise show through.
  return createPortal(
    <div className="fixed inset-0 z-40 flex justify-end">
      <div className="absolute inset-0 bg-black/30" onClick={onClose} />
      <aside ref={panel} role="dialog" aria-modal="true" aria-labelledby={baslikId} className="relative flex h-full w-full max-w-xl flex-col bg-surface shadow-xl">
        <header className="flex items-start justify-between gap-3 border-b border-hairline px-6 py-4">
          <div className="min-w-0">
            <h2 ref={baslik} id={baslikId} tabIndex={-1} className="truncate text-base font-semibold outline-none">
              {title}
            </h2>
            {subtitle && <div className="mt-0.5 text-sm text-ink-2">{subtitle}</div>}
          </div>
          <button type="button" aria-label="Kapat" onClick={onClose} className="grid h-8 w-8 place-items-center rounded-lg text-ink-2 hover:bg-ink/5 hover:text-ink">
            <X size={17} />
          </button>
        </header>
        <div className="flex-1 overflow-y-auto px-6 py-5">{children}</div>
      </aside>
    </div>,
    document.body,
  );
}

export function Tabs<T extends string>({ value, onChange, tabs }: { value: T; onChange: (v: T) => void; tabs: { value: T; label: string; hidden?: boolean }[] }) {
  return (
    <div className="mb-5 flex gap-1 border-b border-hairline">
      {tabs
        .filter((t) => !t.hidden)
        .map((t) => (
          <button
            key={t.value}
            type="button"
            aria-current={t.value === value ? "page" : undefined}
            onClick={() => onChange(t.value)}
            className={cx(
              "-mb-px border-b-2 px-3 pb-2.5 text-sm",
              t.value === value ? "border-accent font-medium text-ink" : "border-transparent text-ink-2 hover:text-ink",
            )}
          >
            {t.label}
          </button>
        ))}
    </div>
  );
}
