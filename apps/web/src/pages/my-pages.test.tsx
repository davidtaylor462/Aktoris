import { describe, expect, it, vi } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ForkDialog, maxForkSeq } from "../components/ForkDialog";
import { approval, fakeApi, renderWith, run, step } from "../my-test-utils";
import { ApprovalsPage } from "./ApprovalsPage";
import { PolicyPage } from "./PolicyPage";
import { RunPage } from "./RunPage";
import { RunsPage } from "./RunsPage";
import { UsagePage } from "./UsagePage";
import { AuditPage } from "./AuditPage";

describe("RunsPage", () => {
  it("lists runs with status, agent and cost, and links to the inspector", async () => {
    const { client } = fakeApi({ "GET /v1/runs": [run(), run({ id: "run-2", status: "waiting_approval", agentSlug: null, agentId: "abcdef123456" })] });
    renderWith(client, <RunsPage />);
    expect(await screen.findByText("helper")).toBeTruthy();
    expect(screen.getByText("completed")).toBeTruthy();
    expect(screen.getByText("needs approval")).toBeTruthy();
    expect(screen.getByText("abcdef12")).toBeTruthy(); // unknown slug falls back to the id
    expect(screen.getByRole("link", { name: "helper" }).getAttribute("href")).toBe("#/runs/run-1");
  });

  it("shows an empty state and sends the chosen status filter", async () => {
    const urls: string[] = [];
    const { client } = fakeApi({ "GET /v1/runs": (_b: unknown, u: URL) => (urls.push(u.search), { json: [] }) });
    renderWith(client, <RunsPage />);
    expect(await screen.findByText("No runs yet")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Failed" }));
    await screen.findByText("No runs match this filter");
    expect(urls.at(-1)).toContain("status=failed%2Cbudget_exceeded%2Ccancelled");
  });

  it("surfaces a server error instead of an empty list", async () => {
    const { client } = fakeApi({ "GET /v1/runs": () => ({ status: 500, json: { error: "db down" } }) });
    renderWith(client, <RunsPage />);
    expect((await screen.findByRole("alert")).textContent).toContain("db down");
  });
});

describe("RunPage", () => {
  const base = (r: object, extra: Record<string, unknown> = {}) => ({
    "GET /v1/runs/run-1": r,
    "GET /v1/runs/run-1/children": [],
    "GET /v1/approvals": [],
    "GET /v1/runs/run-1/stream": () => ({ status: 404, json: {} }),
    ...extra,
  });

  it("renders a step waterfall with tool decisions and expands a step to show input and output", async () => {
    const steps = [step(0), step(1, { type: "tool_call", input: { name: "fs.write", args: { p: 1 }, decision: { action: "redact" } }, output: { result: { text: "ok", isError: false } } }), step(2)];
    const { client } = fakeApi(base({ ...run(), steps }));
    renderWith(client, <RunPage id="run-1" />);
    const row = await screen.findByRole("button", { name: "Step 1: fs.write" });
    expect(within(row).getByText("redact")).toBeTruthy();
    expect(screen.queryByText(/"isError": false/)).toBeNull();
    await userEvent.click(row);
    expect(screen.getAllByText("Input").length).toBeGreaterThan(0);
    expect(screen.getByText(/"isError": false/)).toBeTruthy();
    expect(screen.getByText("$0.012")).toBeTruthy();
  });

  it("shows the failure reason, and an empty step list gracefully", async () => {
    const { client } = fakeApi(base({ ...run({ status: "failed", error: "max turns exceeded (10)", output: null }), steps: [] }));
    renderWith(client, <RunPage id="run-1" />);
    expect((await screen.findByRole("alert")).textContent).toContain("max turns exceeded");
    expect(screen.getByText("No steps recorded yet.")).toBeTruthy();
  });

  it("lets a human approve a held call right on the run page", async () => {
    const approve = vi.fn(() => ({ json: approval({ status: "approved" }) }));
    const { client, calls } = fakeApi(base({ ...run({ status: "waiting_approval", endedAt: null }), steps: [step(0), step(1, { type: "tool_call", status: "pending", output: null, input: { name: "fs.write", decision: { action: "hold" } } })] }, {
      "GET /v1/approvals": [approval()],
      "POST /v1/approvals/ap-1/approve": approve,
    }));
    renderWith(client, <RunPage id="run-1" />);
    await userEvent.click(await screen.findByRole("button", { name: "Approve" }));
    await waitFor(() => expect(approve).toHaveBeenCalled());
    expect(calls.find((c) => c.key === "POST /v1/approvals/ap-1/approve")?.body).toEqual({ decidedBy: "dashboard" });
  });

  it("lists sub-agent runs", async () => {
    const { client } = fakeApi(base({ ...run(), steps: [] }, { "GET /v1/runs/run-1/children": [run({ id: "kid", agentSlug: "worker", input: "sub task", parentRunId: "run-1" })] }));
    renderWith(client, <RunPage id="run-1" />);
    expect((await screen.findByRole("link", { name: /worker/ })).getAttribute("href")).toBe("#/runs/kid");
  });
});

describe("ForkDialog", () => {
  it("only offers fork points before the first unfinished step", () => {
    expect(maxForkSeq([])).toBe(0);
    expect(maxForkSeq([step(0), step(1), step(2)] as never)).toBe(3);
    expect(maxForkSeq([step(0), step(1, { status: "pending" }), step(2)] as never)).toBe(1);
  });

  it("forks from the chosen step with only the fields that changed, then closes", async () => {
    const { client, calls } = fakeApi({ "POST /v1/runs/run-1/fork": { id: "new-run" } });
    const onClose = vi.fn();
    renderWith(client, <ForkDialog runId="run-1" input="original" steps={[step(0), step(1), step(2)] as never} onClose={onClose} />);
    await userEvent.selectOptions(screen.getByRole("combobox"), "1");
    const input = screen.getByDisplayValue("original");
    await userEvent.clear(input);
    await userEvent.type(input, "changed");
    await userEvent.type(screen.getByPlaceholderText("Keep the agent's original model"), "claude-x");
    await userEvent.click(screen.getByRole("button", { name: "Fork run" }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(calls[0]!.body).toEqual({ fromSeq: 1, input: "changed", model: "claude-x" });
    expect(window.location.hash).toBe("#/runs/new-run");
  });

  it("sends nothing but fromSeq when no override was touched, and reports a rejected fork", async () => {
    const { client, calls } = fakeApi({ "POST /v1/runs/run-1/fork": () => ({ status: 409, json: { error: "cannot_fork" } }) });
    const onClose = vi.fn();
    renderWith(client, <ForkDialog runId="run-1" input="same" steps={[step(0)] as never} onClose={onClose} />);
    await userEvent.click(screen.getByRole("button", { name: "Fork run" }));
    expect((await screen.findByRole("alert")).textContent).toContain("cannot_fork");
    expect(calls[0]!.body).toEqual({ fromSeq: 1 });
    expect(onClose).not.toHaveBeenCalled();
  });

  it("closes on Escape", async () => {
    const { client } = fakeApi({});
    const onClose = vi.fn();
    renderWith(client, <ForkDialog runId="r" input="x" steps={[]} onClose={onClose} />);
    await userEvent.keyboard("{Escape}");
    expect(onClose).toHaveBeenCalled();
  });
});

describe("ApprovalsPage", () => {
  it("approves and rejects held calls and refreshes", async () => {
    let pending = [approval(), approval({ id: "ap-2", toolName: "mail.send" })];
    const { client, calls } = fakeApi({
      "GET /v1/approvals": (_b: unknown, u: URL) => ({ json: u.searchParams.get("status") === "pending" ? pending : [] }),
      "POST /v1/approvals/ap-1/approve": () => ((pending = pending.filter((a) => a.id !== "ap-1")), { json: approval({ status: "approved" }) }),
      "POST /v1/approvals/ap-2/reject": () => ((pending = pending.filter((a) => a.id !== "ap-2")), { json: approval({ status: "rejected" }) }),
    });
    renderWith(client, <ApprovalsPage />);
    const first = await screen.findByRole("article", { name: "Approval for fs.write" });
    await userEvent.click(within(first).getByRole("button", { name: "Approve" }));
    await waitFor(() => expect(screen.queryByRole("article", { name: "Approval for fs.write" })).toBeNull());
    await userEvent.click(within(screen.getByRole("article", { name: "Approval for mail.send" })).getByRole("button", { name: "Reject" }));
    expect(await screen.findByText("Nothing waiting")).toBeTruthy();
    expect(calls.filter((c) => c.key.startsWith("POST")).map((c) => c.key)).toEqual(["POST /v1/approvals/ap-1/approve", "POST /v1/approvals/ap-2/reject"]);
  });

  it("treats 'already decided' as a refresh, not an error", async () => {
    let calls = 0;
    const { client } = fakeApi({
      "GET /v1/approvals": () => ({ json: calls++ === 0 ? [approval()] : [] }),
      "POST /v1/approvals/ap-1/approve": () => ({ status: 409, json: { error: "already_decided" } }),
    });
    renderWith(client, <ApprovalsPage />);
    await userEvent.click(await screen.findByRole("button", { name: "Approve" }));
    expect(await screen.findByText("Nothing waiting")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

describe("PolicyPage", () => {
  it("evaluates inline rules, shows the decision, and highlights the matching rule", async () => {
    const { client, calls } = fakeApi({
      "GET /v1/policies": [],
      "POST /v1/policies/test": () => ({ json: { action: "deny", reason: "blocked by rule: Block destructive shell", ruleId: "no-destructive" } }),
    });
    renderWith(client, <PolicyPage />);
    await userEvent.click(screen.getByRole("button", { name: "Evaluate" }));
    expect(await screen.findByText("DENY")).toBeTruthy();
    expect(screen.getByText("rule: no-destructive")).toBeTruthy();
    const body = calls.at(-1)!.body as { rules: unknown[]; call: { tool: string; riskTier: string; args: { code: string } } };
    expect(body.rules).toHaveLength(3);
    expect(body.call).toMatchObject({ tool: "aktoris.exec", riskTier: "high", args: { code: "rm -rf /tmp/cache" } });
  });

  it("blocks evaluation with a clear message for invalid JSON, rules, or arguments", async () => {
    const { client } = fakeApi({ "GET /v1/policies": [] });
    renderWith(client, <PolicyPage />);
    const args = screen.getByLabelText("Arguments JSON");
    await userEvent.clear(args);
    await userEvent.type(args, "[[1]");
    expect(screen.getByRole("alert").textContent).toContain("Arguments must be a JSON object");
    expect((screen.getByRole("button", { name: "Evaluate" }) as HTMLButtonElement).disabled).toBe(true);
    const rules = screen.getByLabelText("Rules JSON");
    await userEvent.clear(rules);
    await userEvent.type(rules, "[[{{\"id\":1}]");
    expect(screen.getByRole("alert").textContent).toMatch(/^Rules:/);
  });

  it("tests against a stored policy by id", async () => {
    const stored = [{ id: "prod", rules: [{ id: "h", name: "Hold", action: "hold", match: { riskTier: "high" } }] }];
    const { client, calls } = fakeApi({ "GET /v1/policies": stored, "POST /v1/policies/test": { action: "hold", reason: "held", ruleId: "h" } });
    renderWith(client, <PolicyPage />);
    await userEvent.selectOptions(await screen.findByRole("combobox", { name: "Policy" }), "prod");
    expect(await screen.findByText("Hold")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Evaluate" }));
    expect(await screen.findByText("HOLD")).toBeTruthy();
    expect(calls.at(-1)!.body).toMatchObject({ policyId: "prod" });
  });
});

describe("UsagePage", () => {
  const bucket = { runs: 2, costUsd: 0.5, tokensIn: 2000, tokensOut: 500 };
  it("renders totals and accessible charts", async () => {
    const { client } = fakeApi({ "GET /v1/stats": { totals: { ...bucket, runs: 3 }, byDay: [{ day: "2026-01-01", ...bucket }, { day: "2026-01-02", ...bucket }], byAgent: [{ agent: "helper", ...bucket }], byStatus: { completed: 2, failed: 1 } } });
    renderWith(client, <UsagePage />);
    expect(await screen.findByRole("img", { name: /Cost per day/ })).toBeTruthy();
    expect(screen.getByRole("img", { name: /Tokens per day/ })).toBeTruthy();
    expect(screen.getByText("$0.500", { selector: "div" })).toBeTruthy();
    expect(screen.getByText("helper")).toBeTruthy();
  });
  it("shows an empty state with no runs", async () => {
    const { client } = fakeApi({ "GET /v1/stats": { totals: { runs: 0, costUsd: 0, tokensIn: 0, tokensOut: 0 }, byDay: [], byAgent: [], byStatus: {} } });
    renderWith(client, <UsagePage />);
    expect(await screen.findByText("No usage yet")).toBeTruthy();
  });
});

describe("AuditPage", () => {
  const ev = { id: "e1", runId: "run-1", actor: "executor", eventType: "run.started", payload: {}, prevHash: null, hash: "a".repeat(64), timestamp: new Date().toISOString() };
  it("verifies the chain and reports a break", async () => {
    let ok = true;
    const { client } = fakeApi({
      "GET /v1/audit/head": { count: 1, head: "a".repeat(64) },
      "GET /v1/audit": [ev],
      "GET /v1/audit/verify": () => ({ json: ok ? { ok: true, count: 1, head: "a".repeat(64) } : { ok: false, count: 1, failure: { index: 0, id: "e1", reason: "hash mismatch: event content was altered" } } }),
    });
    renderWith(client, <AuditPage />);
    expect(await screen.findByText("run.started")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Verify chain" }));
    expect((await screen.findByRole("status")).textContent).toContain("Chain intact: 1 events");
    ok = false;
    await userEvent.click(screen.getByRole("button", { name: "Verify chain" }));
    expect((await screen.findByRole("alert")).textContent).toContain("hash mismatch");
  });
  it("says so when auditing is disabled", async () => {
    const { client } = fakeApi({ "GET /v1/audit/head": () => ({ status: 404, json: { error: "audit_disabled" } }) });
    renderWith(client, <AuditPage />);
    expect(await screen.findByText("Auditing is not enabled on this server")).toBeTruthy();
  });
});
