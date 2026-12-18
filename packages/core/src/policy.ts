import { z } from "zod";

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
    riskTier: z.enum(["low", "medium", "high"]).optional(),
  }),
  action: PolicyAction,
});
export type PolicyRule = z.infer<typeof PolicyRule>;
