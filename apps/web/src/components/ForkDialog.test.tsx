import { describe, expect, it, vi } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { RunStep } from "@aktoris/core";
import { ForkDialog, maxForkSeq } from "./ForkDialog";
import { fakeApi, httpError, renderWithApi, step } from "../test-utils";

const steps = (...s: Array<Record<string, unknown>>) => s as unknown as RunStep[];

describe("maxForkSeq", () => {
  it("is the number of leading completed steps", () => {
    expect(maxForkSeq([])).toBe(0);
    expect(maxForkSeq(steps(step(0), step(1), step(2)))).toBe(3);
    expect(maxForkSeq(steps(step(0), step(1, { status: "pending" }), step(2)))).toBe(1);
    expect(maxForkSeq(steps(step(0), step(2)))).toBe(1); // a gap ends the replayable prefix
    expect(maxForkSeq(steps(step(1), step(0)))).toBe(2); // order-insensitive
  });
});

describe("ForkDialog", () => {
  it("forks from the chosen step and sends only the overrides that changed", async () => {
    const { client, calls } = fakeApi({ "POST /v1/runs/run-1/fork": () => ({ id: "new-run" }) });
    const onClose = vi.fn();
    renderWithApi(<ForkDialog runId="run-1" input="original task" steps={steps(step(0), step(1))} onClose={onClose} />, client);
    await userEvent.selectOptions(screen.getByRole("combobox"), "1");
    await userEvent.type(screen.getByPlaceholderText(/original model/), "claude-haiku");
    await userEvent.click(screen.getByRole("button", { name: "Fork run" }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(calls[0]!.body).toEqual({ fromSeq: 1, model: "claude-haiku" }); // input untouched => not sent
    expect(window.location.hash).toBe("#/runs/new-run");
  });

  it("sends an edited input", async () => {
    const { client, calls } = fakeApi({ "POST /v1/runs/run-1/fork": () => ({ id: "n" }) });
    renderWithApi(<ForkDialog runId="run-1" input="original" steps={steps(step(0))} onClose={() => {}} />, client);
    const box = screen.getByDisplayValue("original");
    await userEvent.clear(box);
    await userEvent.type(box, "a different task");
    await userEvent.click(screen.getByRole("button", { name: "Fork run" }));
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]!.body).toMatchObject({ fromSeq: 1, input: "a different task" });
  });

  it("only offers fork points that are replayable", () => {
    const { client } = fakeApi({});
    renderWithApi(<ForkDialog runId="run-1" input="x" steps={steps(step(0), step(1, { status: "pending" }))} onClose={() => {}} />, client);
    expect(screen.getAllByRole("option")).toHaveLength(2); // seq 0 and 1; not 2
  });

  it("shows the server's refusal and stays open", async () => {
    const { client } = fakeApi({ "POST /v1/runs/run-1/fork": () => httpError(409, "cannot_fork") });
    const onClose = vi.fn();
    renderWithApi(<ForkDialog runId="run-1" input="x" steps={steps(step(0))} onClose={onClose} />, client);
    await userEvent.click(screen.getByRole("button", { name: "Fork run" }));
    expect((await screen.findByRole("alert")).textContent).toMatch(/cannot_fork/);
    expect(onClose).not.toHaveBeenCalled();
    expect((screen.getByRole("button", { name: "Fork run" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("closes on Escape and on Cancel", async () => {
    const { client } = fakeApi({});
    const onClose = vi.fn();
    renderWithApi(<ForkDialog runId="run-1" input="x" steps={[]} onClose={onClose} />, client);
    await userEvent.keyboard("{Escape}");
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onClose).toHaveBeenCalledTimes(2);
  });
});
