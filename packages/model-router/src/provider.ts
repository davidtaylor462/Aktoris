import type { ModelRequest, ModelResponse } from "@aktoris/core";

export interface ModelProvider {
  readonly name: string;
  complete(req: ModelRequest, signal?: AbortSignal): Promise<ModelResponse>;
}

export class ProviderError extends Error {
  override readonly name = "ProviderError";
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}

/** Optional per-million-token USD pricing. Without it costUsd is 0 (no guessed prices). */
export interface Pricing {
  inPerMTok: number;
  outPerMTok: number;
}

export function computeCost(pricing: Pricing | undefined, tokensIn: number, tokensOut: number): number {
  if (!pricing) return 0;
  return (tokensIn * pricing.inPerMTok + tokensOut * pricing.outPerMTok) / 1_000_000;
}
