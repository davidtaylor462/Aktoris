import { cn } from "./ui";

export interface BarDatum {
  label: string;
  value: number;
  /** Second series stacked on top of `value`. */
  value2?: number;
}

const W = 640;
const H = 210;
const PAD = { l: 66, r: 10, t: 12, b: 30 };

/** A "nice" axis maximum (1, 2, 2.5, 5 × 10ⁿ) so tick labels are round numbers. */
export function niceMax(v: number): number {
  if (v <= 0) return 1;
  const exp = Math.pow(10, Math.floor(Math.log10(v)));
  const f = v / exp;
  return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10) * exp;
}

/** Vertical bars (optionally two stacked series) with a labelled y axis. Accessible: each bar carries a title. */
export function BarChart({
  data,
  format,
  colors = ["var(--color-accent)", "var(--color-info)"],
  ariaLabel,
  seriesNames,
}: {
  data: BarDatum[];
  format: (v: number) => string;
  colors?: [string, string?];
  ariaLabel: string;
  seriesNames?: [string, string?];
}) {
  const max = niceMax(Math.max(0, ...data.map((d) => d.value + (d.value2 ?? 0))));
  const plotW = W - PAD.l - PAD.r;
  const plotH = H - PAD.t - PAD.b;
  const slot = data.length === 0 ? plotW : plotW / data.length;
  const barW = Math.min(44, slot * 0.62);
  const y = (v: number) => PAD.t + plotH - (v / max) * plotH;
  const ticks = [0, 0.5, 1].map((f) => f * max);
  const every = Math.ceil(data.length / 8);
  return (
    <div>
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={ariaLabel} className="w-full">
        {ticks.map((t) => (
          <g key={t}>
            <line x1={PAD.l} x2={W - PAD.r} y1={y(t)} y2={y(t)} stroke="var(--color-line)" strokeDasharray={t === 0 ? undefined : "3 4"} />
            <text x={PAD.l - 8} y={y(t) + 4} textAnchor="end" className="fill-faint font-mono" fontSize="15">
              {format(t)}
            </text>
          </g>
        ))}
        {data.map((d, i) => {
          const x = PAD.l + slot * i + (slot - barW) / 2;
          const h1 = (d.value / max) * plotH;
          const h2 = ((d.value2 ?? 0) / max) * plotH;
          return (
            <g key={d.label}>
              <title>{`${d.label}: ${format(d.value)}${d.value2 !== undefined ? ` + ${format(d.value2)}` : ""}`}</title>
              <rect x={x} y={y(d.value)} width={barW} height={Math.max(h1, d.value > 0 ? 1 : 0)} rx={2} fill={colors[0]} />
              {d.value2 !== undefined && d.value2 > 0 && <rect x={x} y={y(d.value) - h2} width={barW} height={h2} rx={2} fill={colors[1] ?? colors[0]} />}
              {i % every === 0 && (
                <text x={x + barW / 2} y={H - 9} textAnchor="middle" className="fill-faint font-mono" fontSize="15">
                  {d.label.slice(5)}
                </text>
              )}
            </g>
          );
        })}
      </svg>
      {seriesNames && (
        <div className="mt-1 flex gap-4 text-xs text-mute">
          {seriesNames.map((n, i) => n && (
            <span key={n} className="inline-flex items-center gap-1.5">
              <span className="size-2 rounded-sm" style={{ background: colors[i] ?? colors[0] }} />
              {n}
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

/** Horizontal bars for ranked categories; values print at the bar end so nothing depends on color alone. */
export function HBarChart({ data, format, className }: { data: Array<{ label: string; value: number; sub?: string }>; format: (v: number) => string; className?: string }) {
  const max = Math.max(0, ...data.map((d) => d.value));
  return (
    <ul className={cn("space-y-2.5", className)}>
      {data.map((d) => (
        <li key={d.label}>
          <div className="mb-1 flex items-baseline justify-between gap-3 text-sm">
            <span className="truncate font-mono text-xs">{d.label}</span>
            <span className="shrink-0 font-mono text-xs tabular-nums text-mute">
              {format(d.value)}
              {d.sub && <span className="ml-2 text-faint">{d.sub}</span>}
            </span>
          </div>
          <div className="h-1.5 overflow-hidden rounded-full bg-white/5">
            <div className="h-full rounded-full bg-accent" style={{ width: `${max === 0 ? 0 : Math.max(2, (d.value / max) * 100)}%` }} />
          </div>
        </li>
      ))}
    </ul>
  );
}
