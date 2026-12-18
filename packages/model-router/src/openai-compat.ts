import { z } from "zod";
import type { ChatMessage, ModelResponse } from "@aktoris/core";
import { fromWireName, toWireName } from "./wire";
import { ProviderError, computeCost, type ModelProvider, type Pricing } from "./provider";

const Body = z.object({
  choices: z
    .array(
      z.object({
        message: z.object({
          content: z.string().nullable().optional(),
          tool_calls: z
            .array(z.object({ id: z.string(), function: z.object({ name: z.string(), arguments: z.string() }) }))
            .optional(),
        }),
      }),
    )
    .min(1),
  usage: z.object({ prompt_tokens: z.number(), completion_tokens: z.number() }),
});

export interface OpenAICompatOptions {
  baseUrl: string;
  apiKey?: string;
  name?: string;
  pricing?: Pricing;
  fetch?: typeof fetch;
}

function toOpenAIMessage(m: ChatMessage): Record<string, unknown> {
  if (m.role === "tool") return { role: "tool", tool_call_id: m.toolCallId ?? "", content: m.content };
  if (m.role === "assistant" && m.toolCalls && m.toolCalls.length > 0) {
    return {
      role: "assistant",
      content: m.content || null,
      tool_calls: m.toolCalls.map((c) => ({
        id: c.id,
        type: "function",
        function: { name: toWireName(c.name), arguments: JSON.stringify(c.args) },
      })),
    };
  }
  return { role: m.role, content: m.content };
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
          messages: req.messages.map(toOpenAIMessage),
          ...(req.tools && req.tools.length > 0
            ? {
                tools: req.tools.map((t) => ({
                  type: "function",
                  function: { name: toWireName(t.name), ...(t.description ? { description: t.description } : {}), parameters: t.inputSchema },
                })),
              }
            : {}),
          ...(req.maxTokens ? { max_tokens: req.maxTokens } : {}),
        }),
      });
      if (!res.ok) throw new ProviderError(`openai-compat HTTP ${res.status}: ${await res.text()}`, res.status);
      const parsed = Body.safeParse(await res.json().catch(() => null));
      if (!parsed.success) throw new ProviderError("openai-compat: malformed response body", res.status);
      const { choices, usage } = parsed.data;
      const message = choices[0]?.message;
      const toolCalls = (message?.tool_calls ?? []).map((c) => {
        try {
          return { id: c.id, name: fromWireName(c.function.name), args: JSON.parse(c.function.arguments || "{}") as Record<string, unknown> };
        } catch {
          throw new ProviderError(`openai-compat: malformed tool arguments for ${c.function.name}`, res.status);
        }
      });
      return {
        text: message?.content ?? "",
        toolCalls,
        usage: { tokensIn: usage.prompt_tokens, tokensOut: usage.completion_tokens },
        costUsd: computeCost(opts.pricing, usage.prompt_tokens, usage.completion_tokens),
      };
    },
  };
}
