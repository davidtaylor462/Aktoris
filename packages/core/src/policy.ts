import { z } from "zod";
import { RiskTier } from "./tools";

export const PolicyAction = z.enum(["allow", "deny", "hold", "redact"]);
export type PolicyAction = z.infer<typeof PolicyAction>;

export const PolicyRule = z.object({
  id: z.string(),
  name: z.string(),
  match: z.object({
    tool: z.string().optional(),
    argsPattern: z.string().optional(),
    egressDomain: z.string().optional(),
    maxCumulativeUsd: z.number().optional(),
    riskTier: RiskTier.optional(),
  }),
  action: PolicyAction,
});
export type PolicyRule = z.infer<typeof PolicyRule>;

export const PolicyDecision = z.object({
  action: PolicyAction,
  ruleId: z.string().optional(),
  reason: z.string(),
});
export type PolicyDecision = z.infer<typeof PolicyDecision>;
