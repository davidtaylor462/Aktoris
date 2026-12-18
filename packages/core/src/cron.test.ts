import { describe, expect, it } from "vitest";
import { nextCronTime, parseCron } from "./cron";

const next = (expr: string, from: string) => nextCronTime(expr, new Date(from)).toISOString();

describe("cron", () => {
  it("every minute advances exactly one minute, strictly after the reference", () => {
    expect(next("* * * * *", "2026-01-01T00:00:00Z")).toBe("2026-01-01T00:01:00.000Z");
    expect(next("* * * * *", "2026-01-01T00:00:30Z")).toBe("2026-01-01T00:01:00.000Z");
  });
  it("supports steps, lists and ranges", () => {
    expect(next("*/15 * * * *", "2026-01-01T10:16:00Z")).toBe("2026-01-01T10:30:00.000Z");
    expect(next("0,30 * * * *", "2026-01-01T10:00:00Z")).toBe("2026-01-01T10:30:00.000Z");
    expect(next("10-30/10 * * * *", "2026-01-01T10:10:00Z")).toBe("2026-01-01T10:20:00.000Z");
  });
  it("weekday schedules skip the weekend (2026-01-02 is a Friday)", () => {
    expect(next("0 9 * * 1-5", "2026-01-02T09:00:00Z")).toBe("2026-01-05T09:00:00.000Z");
  });
  it("treats 7 as Sunday", () => {
    expect(next("0 0 * * 7", "2026-01-01T00:00:00Z")).toBe("2026-01-04T00:00:00.000Z");
  });
  it("when both day-of-month and day-of-week are restricted, either may match", () => {
    // 15th OR Monday: from Thu 2026-01-01 the first hit is Mon 2026-01-05
    expect(next("0 0 15 * 1", "2026-01-01T00:00:00Z")).toBe("2026-01-05T00:00:00.000Z");
  });
  it("finds Feb 29 across years", () => {
    expect(next("0 0 29 2 *", "2026-03-01T00:00:00Z")).toBe("2028-02-29T00:00:00.000Z");
  });
  it("rolls over month and year", () => {
    expect(next("0 0 1 1 *", "2026-06-15T12:00:00Z")).toBe("2027-01-01T00:00:00.000Z");
  });
  it.each(["", "* * * *", "* * * * * *", "60 * * * *", "* 24 * * *", "* * 0 * *", "* * * 13 *", "a * * * *", "*/0 * * * *", "5-1 * * * *"])(
    "rejects invalid expression %j",
    (expr) => {
      expect(() => parseCron(expr)).toThrow();
    },
  );
  it("rejects an impossible date instead of looping forever", () => {
    expect(() => nextCronTime("0 0 31 2 *", new Date("2026-01-01T00:00:00Z"))).toThrow(/never/i);
  });
});
