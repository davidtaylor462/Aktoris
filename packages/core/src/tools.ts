import { z } from "zod";

export const RiskTier = z.enum(["low", "medium", "high"]);
export type RiskTier = z.infer<typeof RiskTier>;

export const ToolDef = z.object({
  name: z.string(),
  description: z.string().optional(),
  inputSchema: z.record(z.unknown()).default({ type: "object" }),
  riskTier: RiskTier.default("medium"),
});
export type ToolDef = z.infer<typeof ToolDef>;

export const ToolResult = z.object({ text: z.string(), isError: z.boolean().default(false) });
export type ToolResult = z.infer<typeof ToolResult>;

/** MCP server connection. String values may contain `${secret:NAME}` placeholders resolved at the proxy boundary. */
export const McpServerConfig = z.union([
  z.object({
    command: z.string(),
    args: z.array(z.string()).default([]),
    env: z.record(z.string()).default({}),
  }),
  z.object({
    url: z.string().url(),
    headers: z.record(z.string()).default({}),
  }),
]);
export type McpServerConfig = z.infer<typeof McpServerConfig>;

export const McpConfig = z.object({ servers: z.record(McpServerConfig).default({}) });
export type McpConfig = z.infer<typeof McpConfig>;
