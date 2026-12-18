import { z } from "zod";
import type { ModelResponse } from "@aktoris/core";
import { ProviderError, computeCost, type ModelProvider, type Pricing } from "./provider";

const Body = z.object({
  choices: z.array(z.object({ message: z.object({ content: z.string().nullable() }) })).min(1),
  usage: z.object({ prompt_tokens: z.number(), completion_tokens: z.number() }),
});

export interface OpenAICompatOptions {
  baseUrl: string;
  apiKey?: string;
  name?: string;
  pricing?: Pricing;
  fetch?: typeof fetch;
}

export function createOpenAICompatProvider(opts: OpenAICompatOptions): ModelProvider {
  const f = opts.fetch ?? fetch;
  const base = opts.baseUrl.replace(/\/+$/, "");
  return {
    name: opts.name ?? "openai",
    async complete(req, signal): Promise<ModelResponse> {
      const res = await f(`${base}/chat/completions`, {
        method: "POST",
        signal,
        headers: {
          "content-type": "application/json",
          ...(opts.apiKey ? { authorization: `Bearer ${opts.apiKey}` } : {}),
        },
        body: JSON.stringify({
          model: req.model,
          messages: req.messages,
          ...(req.maxTokens ? { max_tokens: req.maxTokens } : {}),
        }),
      });
      if (!res.ok) throw new ProviderError(`openai-compat HTTP ${res.status}: ${await res.text()}`, res.status);
      const parsed = Body.safeParse(await res.json().catch(() => null));
      if (!parsed.success) throw new ProviderError("openai-compat: malformed response body", res.status);
      const { choices, usage } = parsed.data;
      return {
        text: choices[0]?.message.content ?? "",
        toolCalls: [],
        usage: { tokensIn: usage.prompt_tokens, tokensOut: usage.completion_tokens },
        costUsd: computeCost(opts.pricing, usage.prompt_tokens, usage.completion_tokens),
      };
    },
  };
}
