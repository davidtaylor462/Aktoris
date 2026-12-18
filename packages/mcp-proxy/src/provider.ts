import type { ToolDef, ToolResult } from "@aktoris/core";

export interface CallOptions {
  /** Stable per-step key; forwarded to servers so retries after a crash can be de-duplicated. */
  idempotencyKey?: string;
}

export interface ToolProvider {
  listTools(): Promise<ToolDef[]>;
  call(name: string, args: Record<string, unknown>, opts?: CallOptions): Promise<ToolResult>;
  close(): Promise<void>;
}

/** In-process provider, mainly for tests and built-in tools. */
export class StaticToolProvider implements ToolProvider {
  constructor(
    private readonly tools: Array<{
      def: ToolDef;
      handler: (args: Record<string, unknown>) => Promise<ToolResult>;
    }>,
  ) {}
  async listTools(): Promise<ToolDef[]> {
    return this.tools.map((t) => t.def);
  }
  async call(name: string, args: Record<string, unknown>): Promise<ToolResult> {
    const t = this.tools.find((x) => x.def.name === name);
    if (!t) throw new Error(`unknown tool: ${name}`);
    return t.handler(args);
  }
  async close(): Promise<void> {}
}
