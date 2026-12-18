import { z } from "zod";
import type { ChatMessage, ModelResponse } from "@aktoris/core";
import { fromWireName, toWireName } from "./wire";
import { ProviderError, computeCost, type ModelProvider, type Pricing } from "./provider";

const Body = z.object({
  content: z.array(
    z.object({
      type: z.string(),
      text: z.string().optional(),
      id: z.string().optional(),
      name: z.string().optional(),
      input: z.record(z.unknown()).optional(),
    }),
  ),
  usage: z.object({ input_tokens: z.number(), output_tokens: z.number() }),
});

export interface AnthropicOptions {
  apiKey: string;
  baseUrl?: string;
  pricing?: Pricing;
  fetch?: typeof fetch;
}

type AnthropicMessage = { role: "user" | "assistant"; content: string | Array<Record<string, unknown>> };

function toAnthropicMessages(messages: ChatMessage[]): AnthropicMessage[] {
  const out: AnthropicMessage[] = [];
  for (const m of messages) {
    if (m.role === "system") continue;
    if (m.role === "tool") {
      const block = { type: "tool_result", tool_use_id: m.toolCallId ?? "", content: m.content };
      const last = out[out.length - 1];
      // Consecutive tool results must share one user message.
      if (last && last.role === "user" && Array.isArray(last.content) && last.content.every((b) => b.type === "tool_result")) {
        last.content.push(block);
      } else {
        out.push({ role: "user", content: [block] });
      }
    } else if (m.role === "assistant" && m.toolCalls && m.toolCalls.length > 0) {
      out.push({
        role: "assistant",
        content: [
          ...(m.content ? [{ type: "text", text: m.content }] : []),
          ...m.toolCalls.map((c) => ({ type: "tool_use", id: c.id, name: toWireName(c.name), input: c.args })),
        ],
      });
    } else {
      out.push({ role: m.role, content: m.content });
    }
  }
  return out;
}

export function createAnthropicProvider(opts: AnthropicOptions): ModelProvider {
  const f = opts.fetch ?? fetch;
  const base = (opts.baseUrl ?? "https://api.anthropic.com").replace(/\/+$/, "");
  return {
    name: "anthropic",
    async complete(req, signal): Promise<ModelResponse> {
      const system = req.messages.filter((m) => m.role === "system").map((m) => m.content).join("\n\n");
      const messages = toAnthropicMessages(req.messages);
      const tools = req.tools?.map((t) => ({
        name: toWireName(t.name),
        ...(t.description ? { description: t.description } : {}),
        input_schema: t.inputSchema,
      }));
      const res = await f(`${base}/v1/messages`, {
        method: "POST",
        signal,
        headers: { "content-type": "application/json", "x-api-key": opts.apiKey, "anthropic-version": "2023-06-01" },
        body: JSON.stringify({
          model: req.model,
          max_tokens: req.maxTokens ?? 1024,
          ...(system ? { system } : {}),
          messages,
          ...(tools && tools.length > 0 ? { tools } : {}),
        }),
      });
      if (!res.ok) throw new ProviderError(`anthropic HTTP ${res.status}: ${await res.text()}`, res.status);
      const parsed = Body.safeParse(await res.json().catch(() => null));
      if (!parsed.success) throw new ProviderError("anthropic: malformed response body", res.status);
      const { content, usage } = parsed.data;
      return {
        text: content.filter((c) => c.type === "text").map((c) => c.text ?? "").join(""),
        toolCalls: content
          .filter((c) => c.type === "tool_use")
          .map((c) => ({ id: c.id ?? "", name: fromWireName(c.name ?? ""), args: c.input ?? {} })),
        usage: { tokensIn: usage.input_tokens, tokensOut: usage.output_tokens },
        costUsd: computeCost(opts.pricing, usage.input_tokens, usage.output_tokens),
      };
    },
  };
}
