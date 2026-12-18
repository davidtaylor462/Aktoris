/** Minimal 5-field cron (minute hour day-of-month month day-of-week), evaluated in UTC. */

export interface ParsedCron {
  minutes: Set<number>;
  hours: Set<number>;
  days: Set<number>;
  months: Set<number>;
  weekdays: Set<number>;
  dayRestricted: boolean;
  weekdayRestricted: boolean;
}

function parseField(field: string, min: number, max: number, name: string): Set<number> {
  const out = new Set<number>();
  for (const part of field.split(",")) {
    const [range = "", stepStr] = part.split("/");
    const step = stepStr === undefined ? 1 : Number(stepStr);
    if (!Number.isInteger(step) || step < 1) throw new Error(`invalid ${name} step: "${part}"`);
    let lo: number;
    let hi: number;
    if (range === "*") {
      lo = min;
      hi = max;
    } else if (/^\d+-\d+$/.test(range)) {
      [lo, hi] = range.split("-").map(Number) as [number, number];
    } else if (/^\d+$/.test(range)) {
      lo = Number(range);
      hi = stepStr === undefined ? lo : max;
    } else {
      throw new Error(`invalid ${name} field: "${part}"`);
    }
    if (lo < min || hi > max || lo > hi) throw new Error(`${name} out of range (${min}-${max}): "${part}"`);
    for (let v = lo; v <= hi; v += step) out.add(v);
  }
  return out;
}

export function parseCron(expr: string): ParsedCron {
  const f = expr.trim().split(/\s+/);
  if (f.length !== 5) throw new Error(`cron expression needs 5 fields, got ${f.length}: "${expr}"`);
  const [mi, h, d, mo, w] = f as [string, string, string, string, string];
  const weekdays = parseField(w, 0, 7, "day-of-week");
  if (weekdays.delete(7)) weekdays.add(0);
  return {
    minutes: parseField(mi, 0, 59, "minute"),
    hours: parseField(h, 0, 23, "hour"),
    days: parseField(d, 1, 31, "day-of-month"),
    months: parseField(mo, 1, 12, "month"),
    weekdays,
    dayRestricted: d !== "*",
    weekdayRestricted: w !== "*",
  };
}

function dayMatches(c: ParsedCron, t: Date): boolean {
  const dom = c.days.has(t.getUTCDate());
  const dow = c.weekdays.has(t.getUTCDay());
  if (c.dayRestricted && c.weekdayRestricted) return dom || dow; // standard cron: either may match
  return dom && dow;
}

/** First matching minute strictly after `after`. Throws if the expression can never fire. */
export function nextCronTime(expr: string, after: Date): Date {
  const c = parseCron(expr);
  const t = new Date(after.getTime());
  t.setUTCSeconds(0, 0);
  t.setUTCMinutes(t.getUTCMinutes() + 1);
  for (let i = 0; i < 200_000; i++) {
    if (!c.months.has(t.getUTCMonth() + 1)) {
      t.setUTCMonth(t.getUTCMonth() + 1, 1);
      t.setUTCHours(0, 0, 0, 0);
    } else if (!dayMatches(c, t)) {
      t.setUTCDate(t.getUTCDate() + 1);
      t.setUTCHours(0, 0, 0, 0);
    } else if (!c.hours.has(t.getUTCHours())) {
      t.setUTCHours(t.getUTCHours() + 1, 0, 0, 0);
    } else if (!c.minutes.has(t.getUTCMinutes())) {
      t.setUTCMinutes(t.getUTCMinutes() + 1);
    } else {
      return t;
    }
  }
  throw new Error(`cron expression "${expr}" never fires`);
}
