import { z } from "zod";
import { MemoryScope, type StepType, type ToolDef } from "@aktoris/core";

/** Built-in tools live under this reserved prefix; MCP servers may not use it as their name. */
export const BUILTIN_PREFIX = "aktoris.";
export const isBuiltin = (name: string): boolean => name.startsWith(BUILTIN_PREFIX);

export const HandoffArgs = z.object({ agent: z.string().min(1), input: z.string() });
export const ExecArgs = z.object({
  language: z.enum(["python", "node", "sh"]),
  code: z.string().min(1).max(100_000),
  timeoutMs: z.number().int().min(100).max(120_000).optional(),
});
export const FanoutArgs = z.object({ tasks: z.array(HandoffArgs).min(1) });
const scope = MemoryScope.default("agent");
export const MemorySetArgs = z.object({ key: z.string(), value: z.string(), scope });
export const MemoryGetArgs = z.object({ key: z.string(), scope });
export const MemoryDeleteArgs = z.object({ key: z.string(), scope });
export const MemorySearchArgs = z.object({ query: z.string(), scope, limit: z.number().int().min(1).max(20).optional() });

const scopeProp = { type: "string", enum: ["agent", "thread", "run"], description: "Memory scope (default: agent)" };

export function builtinToolDefs(memoryEnabled: boolean, sandboxEnabled = false): ToolDef[] {
  const defs: ToolDef[] = [
    {
      name: "aktoris.handoff",
      description: "Delegate a task to another registered agent and receive its final answer.",
      inputSchema: {
        type: "object",
        properties: { agent: { type: "string", description: "Agent slug" }, input: { type: "string" } },
        required: ["agent", "input"],
      },
      riskTier: "medium",
    },
    {
      name: "aktoris.fanout",
      description: "Delegate several tasks to agents in parallel; returns one result per task, in order.",
      inputSchema: {
        type: "object",
        properties: {
          tasks: {
            type: "array",
            items: {
              type: "object",
              properties: { agent: { type: "string" }, input: { type: "string" } },
              required: ["agent", "input"],
            },
          },
        },
        required: ["tasks"],
      },
      riskTier: "medium",
    },
  ];
  if (sandboxEnabled) {
    defs.push({
      name: "aktoris.exec",
      description: "Run a code snippet in an isolated sandbox (no network, no access to host files or credentials). Returns exit code, stdout and stderr.",
      inputSchema: {
        type: "object",
        properties: {
          language: { type: "string", enum: ["python", "node", "sh"] },
          code: { type: "string", description: "Source code to run" },
          timeoutMs: { type: "number", description: "Wall-clock limit in ms (default 10000, max 120000)" },
        },
        required: ["language", "code"],
      },
      riskTier: "high",
    });
  }
  if (memoryEnabled) {
    defs.push(
      {
        name: "aktoris.memory_set",
        description: "Store a value under a key in long-term memory.",
        inputSchema: { type: "object", properties: { key: { type: "string" }, value: { type: "string" }, scope: scopeProp }, required: ["key", "value"] },
        riskTier: "medium",
      },
      {
        name: "aktoris.memory_get",
        description: "Read a value from long-term memory by key.",
        inputSchema: { type: "object", properties: { key: { type: "string" }, scope: scopeProp }, required: ["key"] },
        riskTier: "low",
      },
      {
        name: "aktoris.memory_search",
        description: "Semantic search over long-term memory.",
        inputSchema: { type: "object", properties: { query: { type: "string" }, scope: scopeProp, limit: { type: "number" } }, required: ["query"] },
        riskTier: "low",
      },
      {
        name: "aktoris.memory_delete",
        description: "Delete a key from long-term memory.",
        inputSchema: { type: "object", properties: { key: { type: "string" }, scope: scopeProp }, required: ["key"] },
        riskTier: "medium",
      },
    );
  }
  return defs;
}

export function stepTypeFor(toolName: string): StepType {
  if (toolName === "aktoris.handoff" || toolName === "aktoris.fanout") return "handoff";
  if (toolName.startsWith("aktoris.memory_")) return "memory_op";
  return "tool_call";
}
