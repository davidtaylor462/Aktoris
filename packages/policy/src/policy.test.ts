import { describe, expect, it } from "vitest";
import type { PolicyRule } from "@aktoris/core";
import { checkBudget, evaluatePolicy, redactValue } from "./index";

const rule = (r: Partial<PolicyRule> & Pick<PolicyRule, "id" | "action">): PolicyRule => ({ name: r.id, match: {}, ...r });
const ctx = (over: Record<string, unknown> = {}) => ({
  tool: "fs.read",
  args: {},
  allowedTools: ["fs.*"],
  cumulativeUsd: 0,
  riskTier: "medium" as const,
  ...over,
});

describe("evaluatePolicy", () => {
  it("allows an allowed tool when no rule matches", () => {
    expect(evaluatePolicy([], ctx()).action).toBe("allow");
  });
  it("denies a tool not in allowedTools even if a rule would allow it", () => {
    const d = evaluatePolicy([rule({ id: "r", action: "allow", match: { tool: "*" } })], ctx({ tool: "shell.exec" }));
    expect(d.action).toBe("deny");
    expect(d.reason).toMatch(/not allowed/i);
  });
  it("matches tool globs", () => {
    const rules = [rule({ id: "w", action: "hold", match: { tool: "fs.write*" } })];
    expect(evaluatePolicy(rules, ctx({ tool: "fs.write_file" })).action).toBe("hold");
    expect(evaluatePolicy(rules, ctx({ tool: "fs.read" })).action).toBe("allow");
  });
  it("resolves conflicts as deny > hold > redact > allow", () => {
    const rules = [
      rule({ id: "a", action: "allow" }),
      rule({ id: "r", action: "redact" }),
      rule({ id: "h", action: "hold" }),
    ];
    expect(evaluatePolicy(rules, ctx())).toMatchObject({ action: "hold", ruleId: "h" });
    expect(evaluatePolicy([...rules, rule({ id: "d", action: "deny" })], ctx())).toMatchObject({ action: "deny", ruleId: "d" });
    expect(evaluatePolicy(rules.slice(0, 2), ctx()).action).toBe("redact");
  });
  it("matches argsPattern, riskTier, cumulative spend, and egress domains", () => {
    expect(evaluatePolicy([rule({ id: "p", action: "deny", match: { argsPattern: "rm -rf" } })], ctx({ args: { cmd: "rm -rf /" } })).action).toBe("deny");
    expect(evaluatePolicy([rule({ id: "t", action: "hold", match: { riskTier: "high" } })], ctx({ riskTier: "high" })).action).toBe("hold");
    expect(evaluatePolicy([rule({ id: "t", action: "hold", match: { riskTier: "high" } })], ctx()).action).toBe("allow");
    expect(evaluatePolicy([rule({ id: "c", action: "deny", match: { maxCumulativeUsd: 1 } })], ctx({ cumulativeUsd: 1.5 })).action).toBe("deny");
    expect(evaluatePolicy([rule({ id: "c", action: "deny", match: { maxCumulativeUsd: 1 } })], ctx({ cumulativeUsd: 0.5 })).action).toBe("allow");
    const egress = [rule({ id: "e", action: "deny", match: { egressDomain: "*.evil.com" } })];
    expect(evaluatePolicy(egress, ctx({ args: { url: "https://x.evil.com/a" } })).action).toBe("deny");
    expect(evaluatePolicy(egress, ctx({ args: { url: "https://good.com/a" } })).action).toBe("allow");
  });
  it("requires ALL matchers of a rule to match", () => {
    const r = [rule({ id: "m", action: "deny", match: { tool: "fs.*", riskTier: "high" } })];
    expect(evaluatePolicy(r, ctx()).action).toBe("allow");
    expect(evaluatePolicy(r, ctx({ riskTier: "high" })).action).toBe("deny");
  });
  it("fails closed on malformed rules (bad regex)", () => {
    const d = evaluatePolicy([rule({ id: "bad", action: "allow", match: { argsPattern: "(" } })], ctx());
    expect(d.action).toBe("deny");
    expect(d.reason).toMatch(/policy evaluation error/i);
  });
});

describe("redactValue", () => {
  it("scrubs emails, API keys, bearer tokens and SSNs deeply without mutating input", () => {
    const input = { a: "mail bob@example.com now", n: [{ k: "sk-ant-abcdefghijklmnop1234" }], t: "Authorization: Bearer abc.def.ghi", s: "123-45-6789", ok: 5 };
    const out = redactValue(input) as typeof input;
    expect(out.a).toBe("mail [REDACTED:email] now");
    expect(out.n[0]!.k).toBe("[REDACTED:secret]");
    expect(out.t).toContain("[REDACTED:token]");
    expect(out.s).toBe("[REDACTED:ssn]");
    expect(out.ok).toBe(5);
    expect(input.a).toContain("bob@example.com");
  });
});

describe("checkBudget", () => {
  it("is ok without a budget or within limits", () => {
    expect(checkBudget(undefined, { tokens: 1e9, usd: 1e9 }).ok).toBe(true);
    expect(checkBudget({ maxUsd: 1, maxTokens: 100 }, { tokens: 99, usd: 0.99 }).ok).toBe(true);
  });
  it("reports exceeded dollars and tokens (at or over the cap)", () => {
    expect(checkBudget({ maxUsd: 1 }, { tokens: 0, usd: 1 })).toMatchObject({ ok: false });
    expect(checkBudget({ maxTokens: 100 }, { tokens: 100, usd: 0 })).toMatchObject({ ok: false });
  });
});
