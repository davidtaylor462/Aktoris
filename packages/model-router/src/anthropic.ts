import { z } from "zod";
import type { ModelResponse } from "@aktoris/core";
import { ProviderError, computeCost, type ModelProvider, type Pricing } from "./provider";

const Body = z.object({
  content: z.array(z.object({ type: z.string(), text: z.string().optional() })),
  usage: z.object({ input_tokens: z.number(), output_tokens: z.number() }),
});

export interface AnthropicOptions {
  apiKey: string;
  baseUrl?: string;
  pricing?: Pricing;
  fetch?: typeof fetch;
}

export function createAnthropicProvider(opts: AnthropicOptions): ModelProvider {
  const f = opts.fetch ?? fetch;
  const base = (opts.baseUrl ?? "https://api.anthropic.com").replace(/\/+$/, "");
  return {
    name: "anthropic",
    async complete(req, signal): Promise<ModelResponse> {
      const system = req.messages.filter((m) => m.role === "system").map((m) => m.content).join("\n\n");
      const messages = req.messages.filter((m) => m.role !== "system");
      const res = await f(`${base}/v1/messages`, {
        method: "POST",
        signal,
        headers: { "content-type": "application/json", "x-api-key": opts.apiKey, "anthropic-version": "2023-06-01" },
        body: JSON.stringify({
          model: req.model,
          max_tokens: req.maxTokens ?? 1024,
          ...(system ? { system } : {}),
          messages,
        }),
      });
      if (!res.ok) throw new ProviderError(`anthropic HTTP ${res.status}: ${await res.text()}`, res.status);
      const parsed = Body.safeParse(await res.json().catch(() => null));
      if (!parsed.success) throw new ProviderError("anthropic: malformed response body", res.status);
      const { content, usage } = parsed.data;
      return {
        text: content.filter((c) => c.type === "text").map((c) => c.text ?? "").join(""),
        toolCalls: [],
        usage: { tokensIn: usage.input_tokens, tokensOut: usage.output_tokens },
        costUsd: computeCost(opts.pricing, usage.input_tokens, usage.output_tokens),
      };
    },
  };
}
