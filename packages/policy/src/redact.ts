const PATTERNS: Array<[RegExp, string]> = [
  [/\bsk-[A-Za-z0-9_-]{16,}/g, "[REDACTED:secret]"],
  [/\bAKIA[0-9A-Z]{16}\b/g, "[REDACTED:secret]"],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}/g, "[REDACTED:secret]"],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]+/g, "Bearer [REDACTED:token]"],
  [/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[REDACTED:email]"],
  [/\b\d{3}-\d{2}-\d{4}\b/g, "[REDACTED:ssn]"],
];

export function redactString(s: string): string {
  return PATTERNS.reduce((acc, [re, rep]) => acc.replace(re, rep), s);
}

/** Deep-scrubs PII/secrets from JSON-like data. Returns a new value; input is not mutated. */
export function redactValue(value: unknown): unknown {
  if (typeof value === "string") return redactString(value);
  if (Array.isArray(value)) return value.map(redactValue);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redactValue(v)]));
  }
  return value;
}
