import { describe, expect, it } from "vitest";
import { excerpt, formatAgo, formatCost, formatDuration, formatTokens, pretty } from "./format";

describe("format", () => {
  it("formats cost with precision that fits the magnitude", () => {
    expect([0, 0.00042, 0.0123, 0.5, 12.3456].map(formatCost)).toEqual(["$0", "$0.0004", "$0.012", "$0.500", "$12.35"]);
  });
  it("formats tokens compactly", () => {
    expect([0, 999, 1500, 25_000, 2_400_000].map(formatTokens)).toEqual(["0", "999", "1.5k", "25k", "2.4M"]);
  });
  it("formats durations", () => {
    expect([null, 0, 12, 1500, 12_345, 125_000].map((v) => formatDuration(v as number | null))).toEqual(["–", "<1ms", "12ms", "1.50s", "12.3s", "2m 5s"]);
  });
  it("formats relative times and survives bad input", () => {
    const now = Date.parse("2026-01-01T12:00:00Z");
    expect(["2026-01-01T11:59:58Z", "2026-01-01T11:59:00Z", "2026-01-01T09:00:00Z", "2025-12-30T12:00:00Z", null, "nope"].map((v) => formatAgo(v, now))).toEqual(["just now", "1m ago", "3h ago", "2d ago", "–", "–"]);
  });
  it("excerpts any JSON value to one short line", () => {
    expect(excerpt("a\n  b")).toBe("a b");
    expect(excerpt({ k: 1 })).toBe('{"k":1}');
    expect(excerpt("x".repeat(200), 10)).toHaveLength(10);
    expect(excerpt(undefined)).toBe("");
  });
  it("pretty prints", () => {
    expect(pretty({ a: 1 })).toBe('{\n  "a": 1\n}');
    expect(pretty("text")).toBe("text");
  });
});
