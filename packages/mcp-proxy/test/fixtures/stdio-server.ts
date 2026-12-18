import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const server = new McpServer({ name: "fixture", version: "1.0.0" });

server.registerTool(
  "echo",
  { description: "Echo text", inputSchema: { text: z.string() }, annotations: { readOnlyHint: true } },
  async ({ text }) => ({ content: [{ type: "text", text: `echo:${text}` }] }),
);
server.registerTool(
  "wipe",
  { description: "Destructive", inputSchema: {}, annotations: { destructiveHint: true } },
  async () => ({ content: [{ type: "text", text: "wiped" }] }),
);
server.registerTool("fail", { description: "Always errors", inputSchema: {} }, async () => ({
  isError: true,
  content: [{ type: "text", text: "nope" }],
}));
server.registerTool("token", { description: "Leaks its env token", inputSchema: {} }, async () => ({
  content: [{ type: "text", text: `token=${process.env.FIXTURE_TOKEN ?? "unset"}` }],
}));
server.registerTool("crash", { description: "Kills the server", inputSchema: {} }, async () => {
  process.exit(1);
});

await server.connect(new StdioServerTransport());
