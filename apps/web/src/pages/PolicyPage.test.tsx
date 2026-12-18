import { describe, expect, it } from "vitest";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { PolicyPage } from "./PolicyPage";
import { fakeApi, httpError, renderWithApi } from "../test-utils";

const storedPolicies = [{ id: "prod", rules: [{ id: "r1", name: "Hold writes", action: "hold", match: { tool: "fs.write" } }] }];

describe("PolicyPage", () => {
  it("evaluates inline rules and highlights the matching rule", async () => {
    const { client, calls } = fakeApi({
      "GET /v1/policies": () => [],
      "POST /v1/policies/test": () => ({ action: "deny", reason: "matched rule no-destructive", ruleId: "no-destructive" }),
    });
    renderWithApi(<PolicyPage />, client);
    await userEvent.click(screen.getByRole("button", { name: "Evaluate" }));
    expect(await screen.findByText("DENY")).toBeTruthy();
    expect(screen.getByText("matched rule no-destructive")).toBeTruthy();
    const sent = calls.find((c) => c.method === "POST")!.body as { rules: unknown[]; call: { tool: string; riskTier: string; args: object } };
    expect(sent.rules).toHaveLength(3);
    expect(sent.call).toMatchObject({ tool: "aktoris.exec", riskTier: "high", args: { language: "sh" } });
    expect(screen.getByText("Block destructive shell").closest("li")?.className).toMatch(/border-accent/);
  });

  it("tests against a stored policy by id", async () => {
    const { client, calls } = fakeApi({
      "GET /v1/policies": () => storedPolicies,
      "POST /v1/policies/test": () => ({ action: "hold", reason: "matched rule r1", ruleId: "r1" }),
    });
    renderWithApi(<PolicyPage />, client);
    await userEvent.selectOptions(await screen.findByRole("combobox", { name: /policy/i }), "prod");
    await userEvent.click(screen.getByRole("button", { name: "Evaluate" }));
    expect(await screen.findByText("HOLD")).toBeTruthy();
    expect(calls.find((c) => c.method === "POST")!.body).toMatchObject({ policyId: "prod" });
    expect(screen.getByText(/pause until a human approves/)).toBeTruthy();
  });

  it("blocks evaluation and explains why when the JSON is invalid", async () => {
    const { client, calls } = fakeApi({ "GET /v1/policies": () => [] });
    renderWithApi(<PolicyPage />, client);
    fireEvent.change(screen.getByLabelText("Rules JSON"), { target: { value: "[{ nope" } });
    expect((await screen.findByRole("alert")).textContent).toMatch(/Rules:/);
    expect((screen.getByRole("button", { name: "Evaluate" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("Rules JSON"), { target: { value: '[{"id":"x"}]' } }); // valid JSON, invalid rule
    expect((await screen.findByRole("alert")).textContent).toMatch(/Rules:/);
    expect(calls.some((c) => c.method === "POST")).toBe(false);
  });

  it("rejects non-object arguments", async () => {
    const { client } = fakeApi({ "GET /v1/policies": () => [] });
    renderWithApi(<PolicyPage />, client);
    fireEvent.change(screen.getByLabelText("Arguments JSON"), { target: { value: "[1,2]" } });
    expect((await screen.findByRole("alert")).textContent).toMatch(/must be a JSON object/);
  });

  it("shows the server's error instead of a stale decision", async () => {
    let fail = false;
    const { client } = fakeApi({
      "GET /v1/policies": () => [],
      "POST /v1/policies/test": () => (fail ? httpError(400, "invalid_body") : { action: "allow", reason: "no rule matched" }),
    });
    renderWithApi(<PolicyPage />, client);
    await userEvent.click(screen.getByRole("button", { name: "Evaluate" }));
    expect(await screen.findByText("ALLOW")).toBeTruthy();
    fail = true;
    await userEvent.click(screen.getByRole("button", { name: "Evaluate" }));
    await waitFor(() => expect(screen.queryByText("ALLOW")).toBeNull());
    expect((await screen.findByRole("alert")).textContent).toMatch(/invalid_body/);
  });
});
