export interface BudgetLimits {
  maxUsd?: number;
  maxTokens?: number;
}
export interface Usage {
  tokens: number;
  usd: number;
}

/** Hard caps: reaching a limit counts as exceeded, so no further spend happens. */
export function checkBudget(
  budget: BudgetLimits | undefined,
  usage: Usage,
): { ok: true } | { ok: false; reason: string } {
  if (budget?.maxUsd !== undefined && usage.usd >= budget.maxUsd) {
    return { ok: false, reason: `dollar budget exceeded ($${usage.usd.toFixed(4)} of $${budget.maxUsd})` };
  }
  if (budget?.maxTokens !== undefined && usage.tokens >= budget.maxTokens) {
    return { ok: false, reason: `token budget exceeded (${usage.tokens} of ${budget.maxTokens})` };
  }
  return { ok: true };
}
