import type { ToolDef, ToolResult } from "@aktoris/core";
import type { CallOptions, ToolProvider } from "./provider";

/** Aggregates providers under `server.tool` names. */
export class ToolProxy {
  constructor(private readonly providers: Record<string, ToolProvider>) {}

  async listTools(): Promise<ToolDef[]> {
    const lists = await Promise.all(
      Object.entries(this.providers).map(async ([server, p]) => {
        try {
          return (await p.listTools()).map((t) => ({ ...t, name: `${server}.${t.name}` }));
        } catch {
          return []; // an unavailable server must not hide the others' tools
        }
      }),
    );
    return lists.flat();
  }

  async call(fullName: string, args: Record<string, unknown>, opts?: CallOptions): Promise<ToolResult> {
    const dot = fullName.indexOf(".");
    if (dot <= 0 || dot === fullName.length - 1) throw new Error(`invalid tool name: ${fullName}`);
    const server = fullName.slice(0, dot);
    const provider = this.providers[server];
    if (!provider) throw new Error(`unknown tool server: ${server}`);
    return provider.call(fullName.slice(dot + 1), args, opts);
  }

  async close(): Promise<void> {
    await Promise.all(Object.values(this.providers).map((p) => p.close().catch(() => {})));
  }
}
