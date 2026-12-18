import { z } from "zod";

export const AgentSpec = z.object({
  slug: z.string().min(1),
  version: z.number().int().positive(),
  model: z.object({
    provider: z.string().min(1),
    model: z.string().min(1),
    maxTokens: z.number().int().positive().optional(),
  }),
  systemPrompt: z.string().min(1),
  allowedTools: z.array(z.string()).default([]),
  budget: z
    .object({
      maxUsd: z.number().positive().optional(),
      maxTokens: z.number().int().positive().optional(),
      maxTurns: z.number().int().positive().optional(),
    })
    .optional(),
  policyId: z.string().optional(),
  /** If set, `aktoris.handoff`/`aktoris.fanout` may only target these agent slugs. */
  handoffs: z.array(z.string()).optional(),
});
export type AgentSpec = z.infer<typeof AgentSpec>;
