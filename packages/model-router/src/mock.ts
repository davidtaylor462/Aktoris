import type { ModelRequest, ModelResponse } from "@aktoris/core";
import type { ModelProvider } from "./provider";

/** Deterministic provider for tests: replays a script in order. */
export class MockModelProvider implements ModelProvider {
  readonly name = "mock";
  readonly calls: ModelRequest[] = [];
  private index = 0;

  constructor(private readonly script: Array<ModelResponse | Error>) {}

  async complete(req: ModelRequest): Promise<ModelResponse> {
    this.calls.push(req);
    const next = this.script[this.index++];
    if (next === undefined) throw new Error("MockModelProvider script exhausted");
    if (next instanceof Error) throw next;
    return next;
  }
}
