import { z } from "zod";
import { ToolDef } from "./tools";

export const ToolCall = z.object({
  id: z.string(),
  name: z.string(),
  args: z.record(z.unknown()),
});
export type ToolCall = z.infer<typeof ToolCall>;

export const ChatMessage = z.object({
  role: z.enum(["system", "user", "assistant", "tool"]),
  content: z.string(),
  /** assistant messages: tool calls the model made */
  toolCalls: z.array(ToolCall).optional(),
  /** tool messages: which call this answers */
  toolCallId: z.string().optional(),
});
export type ChatMessage = z.infer<typeof ChatMessage>;

export const ModelRequest = z.object({
  model: z.string(),
  messages: z.array(ChatMessage),
  maxTokens: z.number().int().positive().optional(),
  tools: z.array(ToolDef).optional(),
});
export type ModelRequest = z.infer<typeof ModelRequest>;

export const ModelResponse = z.object({
  text: z.string(),
  toolCalls: z.array(ToolCall).default([]),
  usage: z.object({ tokensIn: z.number().int().nonnegative(), tokensOut: z.number().int().nonnegative() }),
  costUsd: z.number().nonnegative().default(0),
});
export type ModelResponse = z.infer<typeof ModelResponse>;
