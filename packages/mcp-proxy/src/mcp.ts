import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { McpServerConfig, RiskTier, ToolDef, ToolResult } from "@aktoris/core";
import type { CallOptions, ToolProvider } from "./provider";
import { resolveSecrets, scrubSecrets, type SecretVault } from "./secrets";

export interface McpProviderOptions {
  callTimeoutMs?: number;
}

function riskTier(a: { readOnlyHint?: boolean; destructiveHint?: boolean } | undefined): RiskTier {
  if (a?.destructiveHint === true) return "high";
  if (a?.readOnlyHint === true) return "low";
  return "medium";
}

/** Governed MCP client. Connects lazily, resolves `${secret:...}` only at connect time, reconnects after failure. */
export class McpToolProvider implements ToolProvider {
  private client: Client | null = null;
  private connecting: Promise<Client> | null = null;
  private readonly usedSecrets = new Set<string>();

  constructor(
    private readonly config: McpServerConfig,
    private readonly vault: SecretVault,
    private readonly opts: McpProviderOptions = {},
  ) {}

  private transport(): Transport {
    const resolve = (v: string) => resolveSecrets(v, this.vault, this.usedSecrets);
    if ("command" in this.config) {
      const env = Object.fromEntries(Object.entries(this.config.env).map(([k, v]) => [k, resolve(v)]));
      return new StdioClientTransport({ command: this.config.command, args: this.config.args, env, stderr: "ignore" });
    }
    const headers = Object.fromEntries(Object.entries(this.config.headers).map(([k, v]) => [k, resolve(v)]));
    return new StreamableHTTPClientTransport(new URL(this.config.url), { requestInit: { headers } });
  }

  private connect(): Promise<Client> {
    if (this.client) return Promise.resolve(this.client);
    this.connecting ??= (async () => {
      const client = new Client({ name: "aktoris", version: "0.1.0" });
      try {
        await client.connect(this.transport()); // resolves secrets here; throws MissingSecretError if absent
      } catch (err) {
        await client.close().catch(() => {});
        throw err;
      } finally {
        this.connecting = null;
      }
      client.onclose = () => {
        if (this.client === client) this.client = null;
      };
      this.client = client;
      return client;
    })();
    return this.connecting;
  }

  private async reset(): Promise<void> {
    const c = this.client;
    this.client = null;
    await c?.close().catch(() => {});
  }

  async listTools(): Promise<ToolDef[]> {
    const client = await this.connect();
    try {
      const { tools } = await client.listTools();
      return tools.map((t) => ({
        name: t.name,
        description: t.description,
        inputSchema: t.inputSchema as Record<string, unknown>,
        riskTier: riskTier(t.annotations),
      }));
    } catch (err) {
      await this.reset();
      throw err;
    }
  }

  async call(name: string, args: Record<string, unknown>, opts?: CallOptions): Promise<ToolResult> {
    const client = await this.connect();
    try {
      const res = await client.callTool(
        { name, arguments: args, ...(opts?.idempotencyKey ? { _meta: { idempotencyKey: opts.idempotencyKey } } : {}) },
        undefined,
        { timeout: this.opts.callTimeoutMs ?? 60_000 },
      );
      const content = (res.content ?? []) as Array<{ type: string; text?: string }>;
      const text = content.map((c) => (c.type === "text" ? (c.text ?? "") : `[non-text content: ${c.type}]`)).join("\n");
      return { text: scrubSecrets(text, this.usedSecrets), isError: res.isError === true };
    } catch (err) {
      await this.reset();
      const message = err instanceof Error ? err.message : String(err);
      throw new Error(scrubSecrets(message, this.usedSecrets));
    }
  }

  async close(): Promise<void> {
    await this.reset();
  }
}
