import type { PolicyDecision, PolicyRule, RiskTier } from "@aktoris/core";
import { globMatch } from "./glob";

export interface PolicyContext {
  tool: string;
  args: Record<string, unknown>;
  allowedTools: string[];
  cumulativeUsd: number;
  riskTier: RiskTier;
}

const SEVERITY: Record<PolicyRule["action"], number> = { allow: 0, redact: 1, hold: 2, deny: 3 };

function collectHostnames(value: unknown, out: Set<string>): void {
  if (typeof value === "string") {
    try {
      const u = new URL(value);
      if (u.protocol === "http:" || u.protocol === "https:") out.add(u.hostname);
    } catch {
      /* not a URL */
    }
  } else if (Array.isArray(value)) {
    for (const v of value) collectHostnames(v, out);
  } else if (value && typeof value === "object") {
    for (const v of Object.values(value)) collectHostnames(v, out);
  }
}

function matches(rule: PolicyRule, ctx: PolicyContext, argsJson: string, hosts: Set<string>): boolean {
  const m = rule.match;
  if (m.tool !== undefined && !globMatch(m.tool, ctx.tool)) return false;
  if (m.argsPattern !== undefined && !new RegExp(m.argsPattern).test(argsJson)) return false;
  if (m.egressDomain !== undefined) {
    const pattern = m.egressDomain;
    if (![...hosts].some((h) => globMatch(pattern, h))) return false;
  }
  if (m.maxCumulativeUsd !== undefined && ctx.cumulativeUsd < m.maxCumulativeUsd) return false;
  if (m.riskTier !== undefined && m.riskTier !== ctx.riskTier) return false;
  return true;
}

/**
 * Deterministic, side-effect-free policy gate. Never throws: any internal error is a DENY (fail-closed).
 * Order of authority: tool must be in allowedTools (rules cannot widen it); among matching rules the
 * most restrictive action wins (deny > hold > redact > allow); no matching rule means allow.
 */
export function evaluatePolicy(rules: PolicyRule[], ctx: PolicyContext): PolicyDecision {
  try {
    if (!ctx.allowedTools.some((g) => globMatch(g, ctx.tool))) {
      return { action: "deny", reason: `tool "${ctx.tool}" is not allowed for this agent` };
    }
    const argsJson = JSON.stringify(ctx.args);
    const hosts = new Set<string>();
    collectHostnames(ctx.args, hosts);

    let winner: PolicyRule | undefined;
    for (const rule of rules) {
      if (!matches(rule, ctx, argsJson, hosts)) continue;
      if (!winner || SEVERITY[rule.action] > SEVERITY[winner.action]) winner = rule;
    }
    if (!winner) return { action: "allow", reason: "no rule matched" };
    return { action: winner.action, ruleId: winner.id, reason: `matched rule "${winner.name}"` };
  } catch (err) {
    return { action: "deny", reason: `policy evaluation error: ${err instanceof Error ? err.message : String(err)}` };
  }
}
