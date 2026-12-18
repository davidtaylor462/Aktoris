import { useState, type ButtonHTMLAttributes, type ReactNode } from "react";
import type { RunStatus } from "@aktoris/core";
import { pretty } from "../lib/format";

export const cn = (...parts: Array<string | false | null | undefined>): string => parts.filter(Boolean).join(" ");

type Tone = "ok" | "info" | "warn" | "bad" | "mute" | "accent" | "violet";
const TONE: Record<Tone, string> = {
  ok: "text-ok bg-ok/10 ring-ok/25",
  info: "text-info bg-info/10 ring-info/25",
  warn: "text-warn bg-warn/10 ring-warn/25",
  bad: "text-bad bg-bad/10 ring-bad/25",
  mute: "text-mute bg-white/5 ring-white/10",
  accent: "text-accent bg-accent/10 ring-accent/25",
  violet: "text-violet-300 bg-violet-400/10 ring-violet-400/25",
};

export function Badge({ tone = "mute", children, dot }: { tone?: Tone; children: ReactNode; dot?: "pulse" | "solid" }) {
  return (
    <span className={cn("inline-flex items-center gap-1.5 rounded-md px-2 py-0.5 text-xs font-medium ring-1 ring-inset whitespace-nowrap", TONE[tone])}>
      {dot && <span className={cn("size-1.5 rounded-full bg-current", dot === "pulse" && "animate-pulse-bar")} aria-hidden />}
      {children}
    </span>
  );
}

const STATUS: Record<RunStatus, { tone: Tone; label: string; dot?: "pulse" | "solid" }> = {
  queued: { tone: "mute", label: "queued", dot: "solid" },
  running: { tone: "info", label: "running", dot: "pulse" },
  waiting_approval: { tone: "warn", label: "needs approval", dot: "pulse" },
  completed: { tone: "ok", label: "completed", dot: "solid" },
  failed: { tone: "bad", label: "failed", dot: "solid" },
  cancelled: { tone: "mute", label: "cancelled", dot: "solid" },
  budget_exceeded: { tone: "warn", label: "over budget", dot: "solid" },
};

export function StatusBadge({ status }: { status: RunStatus }) {
  const s = STATUS[status];
  return (
    <Badge tone={s.tone} dot={s.dot}>
      {s.label}
    </Badge>
  );
}

export const DECISION_TONE: Record<"allow" | "redact" | "hold" | "deny", Tone> = { allow: "ok", redact: "info", hold: "warn", deny: "bad" };

export function Button({ variant = "default", className, ...rest }: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: "default" | "primary" | "danger" | "ghost" }) {
  const styles = {
    default: "bg-raised text-fg ring-1 ring-inset ring-line hover:bg-[#1f242c]",
    primary: "bg-accent text-black font-semibold hover:brightness-110",
    danger: "bg-bad/10 text-bad ring-1 ring-inset ring-bad/30 hover:bg-bad/20",
    ghost: "text-mute hover:text-fg hover:bg-white/5",
  }[variant];
  return (
    <button
      type="button"
      {...rest}
      className={cn("inline-flex items-center justify-center gap-2 rounded-md px-3 py-1.5 text-sm transition disabled:opacity-40 disabled:pointer-events-none cursor-pointer", styles, className)}
    />
  );
}

export function Card({ children, className }: { children: ReactNode; className?: string }) {
  return <section className={cn("rounded-lg border border-line bg-panel", className)}>{children}</section>;
}

export function PageHeader({ title, subtitle, actions }: { title: ReactNode; subtitle?: ReactNode; actions?: ReactNode }) {
  return (
    <header className="mb-6 flex flex-wrap items-end justify-between gap-4">
      <div className="min-w-0">
        <h1 className="text-xl font-semibold tracking-tight">{title}</h1>
        {subtitle && <p className="mt-1 text-sm text-mute">{subtitle}</p>}
      </div>
      {actions && <div className="flex items-center gap-2">{actions}</div>}
    </header>
  );
}

export function Empty({ title, hint, children }: { title: string; hint?: ReactNode; children?: ReactNode }) {
  return (
    <div className="flex flex-col items-center gap-2 rounded-lg border border-dashed border-line px-6 py-14 text-center">
      <p className="font-medium">{title}</p>
      {hint && <p className="max-w-md text-sm text-mute">{hint}</p>}
      {children}
    </div>
  );
}

export function ErrorNote({ error, onRetry }: { error: Error; onRetry?: () => void }) {
  return (
    <div role="alert" className="flex items-start justify-between gap-4 rounded-lg border border-bad/30 bg-bad/5 px-4 py-3 text-sm text-bad">
      <span className="min-w-0 break-words">{error.message}</span>
      {onRetry && (
        <Button variant="ghost" onClick={onRetry} className="shrink-0 !py-0.5">
          Retry
        </Button>
      )}
    </div>
  );
}

export function Loading({ label = "Loading…" }: { label?: string }) {
  return (
    <p role="status" className="py-10 text-center text-sm text-mute">
      {label}
    </p>
  );
}

/** Pretty-printed JSON that stays readable: long values are clipped until the reader asks for the rest. */
export function JsonBlock({ value, limit = 1600, label }: { value: unknown; limit?: number; label?: string }) {
  const [open, setOpen] = useState(false);
  const text = pretty(value);
  const clipped = !open && text.length > limit;
  return (
    <div>
      {label && <div className="mb-1 text-xs font-medium uppercase tracking-wide text-faint">{label}</div>}
      <pre className="max-h-96 overflow-auto rounded-md border border-line bg-bg p-3 font-mono text-xs leading-relaxed whitespace-pre-wrap break-words text-[#c9ced6]">
        {clipped ? `${text.slice(0, limit)}…` : text}
      </pre>
      {text.length > limit && (
        <button type="button" onClick={() => setOpen(!open)} className="mt-1 cursor-pointer text-xs text-mute hover:text-fg">
          {open ? "Show less" : `Show all (${text.length.toLocaleString()} chars)`}
        </button>
      )}
    </div>
  );
}

export function Stat({ label, value, sub }: { label: string; value: ReactNode; sub?: ReactNode }) {
  return (
    <div className="rounded-lg border border-line bg-panel px-4 py-3">
      <div className="text-xs font-medium uppercase tracking-wide text-faint">{label}</div>
      <div className="mt-1 font-mono text-2xl tabular-nums">{value}</div>
      {sub && <div className="mt-0.5 text-xs text-mute">{sub}</div>}
    </div>
  );
}

export function Mono({ children, className }: { children: ReactNode; className?: string }) {
  return <span className={cn("font-mono text-[0.8em] text-mute", className)}>{children}</span>;
}
