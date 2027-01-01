import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CommandBlock } from "./CommandBlock";
import type { TerminalEntry } from "@shared/types/terminal";
import { useChatDraftStore } from "@/stores/chatDraftStore";

describe("CommandBlock", () => {
  it("renders a standard command output with exact whitespace", () => {
    const entry: TerminalEntry = {
      id: "1",
      command: "oc get nodes",
      output: "master-0   Ready",
      timestamp: Date.now(),
      exitCode: 0,
      type: "oc",
    };
    const { container } = render(<CommandBlock entry={entry} />);

    const preElement = container.querySelector("pre");
    expect(preElement).toBeDefined();

    // Assert exact text content without normalized whitespace
    expect(preElement?.textContent).toBe("master-0   Ready");

    // Assert the presence of the class that preserves whitespace
    expect(preElement?.className).toContain("whitespace-pre-wrap");
  });

  it("renders an exit code and error output for a failing or degraded KQL query", () => {
    const entry: TerminalEntry = {
      id: "2",
      command: "ClusterLogs | take 10",
      output: "// mock query received\nError: timeout",
      timestamp: Date.now(),
      exitCode: 1,
      type: "kql",
    };
    const { container } = render(<CommandBlock entry={entry} />);

    const preElement = container.querySelector("pre");
    expect(preElement).toBeDefined();

    // Test that the newline is preserved literally
    expect(preElement?.textContent).toBe("// mock query received\nError: timeout");
    expect(preElement?.className).toContain("whitespace-pre-wrap");

    expect(screen.getByText("exit code: 1")).toBeDefined();
  });

  it("marks a replayed answer, and only a replayed one", () => {
    const entry: TerminalEntry = {
      id: "3",
      command: "oc get nodes",
      output: "master-0   Ready",
      timestamp: Date.now(),
      exitCode: 0,
      type: "oc",
      mode: "replay",
    };
    const { rerender } = render(<CommandBlock entry={entry} />);
    expect(screen.getByText("(repeated; nothing changed since)")).toBeDefined();

    rerender(<CommandBlock entry={{ ...entry, mode: undefined }} />);
    expect(screen.queryByText("(repeated; nothing changed since)")).toBeNull();
  });
});

describe("CommandBlock watch", () => {
  const T0 = Date.parse("2026-12-23T10:00:00Z");
  const watched = (stoppedAt?: number): TerminalEntry => ({
    id: "w",
    command: "oc get machines -n openshift-machine-api -w",
    output: "NAME   PHASE\nm-new  Provisioning",
    timestamp: T0,
    exitCode: 0,
    type: "oc",
    mode: "scenario-state",
    watch: {
      events: [
        { afterMs: 15_000, line: "m-new  Provisioned" },
        { afterMs: 35_000, line: "m-new  Running" },
      ],
      durationMs: 38_000,
      ...(stoppedAt === undefined ? {} : { stoppedAt }),
    },
  });

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
  });
  afterEach(() => vi.useRealTimers());

  it("prints each row when it is due, then ends", () => {
    const { container } = render(<CommandBlock entry={watched()} />);
    const text = () => container.querySelector("pre")?.textContent ?? "";
    expect(text()).not.toContain("Provisioned");
    expect(screen.getByRole("button", { name: "Stop" })).toBeTruthy();
    act(() => vi.advanceTimersByTime(16_000));
    expect(text()).toContain("m-new  Provisioned");
    expect(text()).not.toContain("Running");
    act(() => vi.advanceTimersByTime(23_000));
    expect(text()).toContain("m-new  Running");
    expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
    expect(container.textContent).toContain("^C");
  });

  it("prints nothing after it was stopped", () => {
    const { container } = render(<CommandBlock entry={watched(T0 + 10_000)} />);
    act(() => vi.advanceTimersByTime(40_000));
    expect(container.querySelector("pre")?.textContent).not.toContain("Provisioned");
    expect(container.textContent).toContain("^C");
  });
});

describe("CommandBlock watch stopped while mounted", () => {
  const T0 = Date.parse("2026-12-23T10:00:00Z");
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
  });
  afterEach(() => vi.useRealTimers());

  it("ends at once when Stop lands between ticks", () => {
    const entry: TerminalEntry = {
      id: "w2",
      command: "oc get machines -n openshift-machine-api -w",
      output: "NAME",
      timestamp: T0,
      exitCode: 0,
      type: "oc",
      watch: { events: [{ afterMs: 15_000, line: "late" }], durationMs: 18_000 },
    };
    const { container, rerender } = render(<CommandBlock entry={entry} />);
    act(() => vi.advanceTimersByTime(4_700));
    vi.setSystemTime(T0 + 5_000);
    rerender(<CommandBlock entry={{ ...entry, watch: { ...entry.watch!, stoppedAt: T0 + 5_000 } }} />);
    expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
    expect(container.textContent).toContain("^C");
  });
});

describe("CommandBlock on a touch screen", () => {
  const entry: TerminalEntry = {
    id: "t1",
    command: "oc describe route web",
    output: "Name:    web\n\nStatus:  Rejected",
    timestamp: 0,
    exitCode: 0,
    type: "oc",
  };
  const touch = (matches: boolean) =>
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: matches && query === "(any-pointer: coarse)",
      addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  const draft = () => useChatDraftStore.getState().draft;

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    useChatDraftStore.getState().setDraft("");
  });

  it("quotes the tapped line in the chat message, and takes it out on a second tap", () => {
    touch(true);
    const { container } = render(<CommandBlock entry={entry} />);
    expect(container.querySelector("pre")?.textContent).toBe(entry.output);

    const line = screen.getByRole("button", { name: /Rejected/ });
    fireEvent.click(line);
    expect(draft()).toBe("`Status: Rejected`\n");
    expect(line.getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("button", { name: /Name/ }).getAttribute("aria-pressed")).toBe("false");

    fireEvent.click(line);
    expect(draft()).toBe("");
  });

  it("leaves a line alone while text is selected", () => {
    touch(true);
    vi.stubGlobal("getSelection", () => ({ isCollapsed: false }));
    render(<CommandBlock entry={entry} />);
    const line = screen.getByRole("button", { name: /Rejected/ });
    fireEvent.pointerDown(line, { pointerType: "touch" });
    // The press itself clears the selection.
    vi.stubGlobal("getSelection", () => ({ isCollapsed: true }));
    fireEvent.click(line);
    expect(draft()).toBe("");

    fireEvent.pointerDown(line, { pointerType: "touch" });
    fireEvent.click(line);
    expect(draft()).toBe("`Status: Rejected`\n");
  });

  it("ignores the mouse of a laptop that also has a touch screen", () => {
    touch(true);
    render(<CommandBlock entry={entry} />);
    const line = screen.getByRole("button", { name: /Rejected/ });
    fireEvent(line, Object.assign(new MouseEvent("pointerdown", { bubbles: true }), { pointerType: "mouse" }));
    fireEvent.click(line);
    expect(draft()).toBe("");
  });

  it("has no tappable lines without a touch screen", () => {
    touch(false);
    render(<CommandBlock entry={entry} />);
    expect(screen.queryByRole("button")).toBeNull();
  });
});
