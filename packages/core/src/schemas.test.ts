import { describe, expect, it } from "vitest";
import { AgentSpec, RunStatus, PolicyRule, StepType } from "./index";

const validSpec = {
  slug: "helper",
  version: 1,
  model: { provider: "mock", model: "m" },
  systemPrompt: "You help.",
};

describe("schemas", () => {
  it("parses a valid AgentSpec with defaults", () => {
    const s = AgentSpec.parse(validSpec);
    expect(s.allowedTools).toEqual([]);
  });
  it("rejects AgentSpec without systemPrompt", () => {
    const { systemPrompt: _s, ...rest } = validSpec;
    expect(() => AgentSpec.parse(rest)).toThrow();
  });
  it("rejects unknown RunStatus", () => {
    expect(() => RunStatus.parse("done")).toThrow();
    expect(RunStatus.parse("budget_exceeded")).toBe("budget_exceeded");
  });
  it("rejects unknown PolicyRule action", () => {
    expect(() => PolicyRule.parse({ id: "r", name: "n", action: "maybe", match: {} })).toThrow();
    expect(PolicyRule.parse({ id: "r", name: "n", action: "hold", match: { tool: "shell" } }).action).toBe("hold");
  });
  it("StepType covers spec values", () => {
    for (const t of ["llm_call", "tool_call", "policy_check", "approval_gate", "handoff", "memory_op"]) {
      expect(StepType.parse(t)).toBe(t);
    }
  });
});
