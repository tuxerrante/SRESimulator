import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useCommand } from "./useCommand";
import { useGameStore } from "@/stores/gameStore";
import type { Scenario } from "@shared/types/game";

const captureFrontendErrorMock = vi.fn();

vi.mock("@/lib/telemetry/request-context", () => ({
  buildTelemetryHeaders: vi.fn().mockResolvedValue({}),
}));

vi.mock("@/lib/telemetry/capture", () => ({
  captureFrontendError: (...args: unknown[]) => captureFrontendErrorMock(...args),
}));

function createScenario(): Scenario {
  return {
    id: "scenario-504",
    platform: "openshift",
    title: "Gateway timeout scenario",
    difficulty: "easy",
    description: "Testing command timeout handling",
    incidentTicket: {
      id: "INC-504",
      severity: "Sev2",
      title: "Gateway timeout in command simulation",
      description: "Command execution proxy timed out",
      customerImpact: "High latency for investigators",
      reportedTime: "2026-06-04T17:30:00Z",
      clusterName: "aro-test",
      region: "westeurope",
    },
    clusterContext: {
      name: "aro-test",
      version: "4.16.0",
      region: "westeurope",
      nodeCount: 3,
      status: "degraded",
      recentEvents: [],
      alerts: [],
      upgradeHistory: [],
    },
  };
}

function Harness() {
  const { executeCommand } = useCommand();

  return (
    <button
      type="button"
      onClick={() => {
        void executeCommand("oc get pods -A", "oc");
      }}
    >
      Run command
    </button>
  );
}

describe("useCommand 504 handling", () => {
  beforeEach(() => {
    useGameStore.getState().resetGame();
    useGameStore.getState().startGame(createScenario(), "session-token");
    captureFrontendErrorMock.mockReset();
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    vi.unstubAllGlobals();
    useGameStore.getState().resetGame();
  });

  it("shows a friendly retry message for non-JSON 504 responses", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: false,
        status: 504,
        text: async () => "<html>gateway timeout</html>",
      } as Response),
    );

    render(<Harness />);
    fireEvent.click(screen.getByRole("button", { name: "Run command" }));

    await waitFor(() => {
      expect(useGameStore.getState().terminalEntries.length).toBe(1);
    });

    const [entry] = useGameStore.getState().terminalEntries;
    expect(entry.exitCode).toBe(1);
    expect(entry.output).toBe(
      "Error: Command request timed out (504). Please try running the command again.",
    );
  });

  it("shows the same friendly retry message for JSON 504 responses", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: false,
        status: 504,
        text: async () => '{"error":"Gateway Timeout"}',
      } as Response),
    );

    render(<Harness />);
    fireEvent.click(screen.getByRole("button", { name: "Run command" }));

    await waitFor(() => {
      expect(useGameStore.getState().terminalEntries.length).toBe(1);
    });

    const [entry] = useGameStore.getState().terminalEntries;
    expect(entry.exitCode).toBe(1);
    expect(entry.output).toBe(
      "Error: Command request timed out (504). Please try running the command again.",
    );
  });
});

describe("useCommand state-change reporting", () => {
  beforeEach(() => {
    useGameStore.getState().resetGame();
    useGameStore.getState().startGame(createScenario(), "session-token");
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    vi.unstubAllGlobals();
    useGameStore.getState().resetGame();
  });

  it("lists state-changing commands with their times and whether the backend rendered them", async () => {
    const entry = (command: string, exitCode: number, timestamp: number, mode?: string) => ({
      id: command + timestamp,
      command,
      output: "",
      timestamp,
      exitCode,
      type: "oc" as const,
      mode,
    });
    const add = useGameStore.getState().addTerminalEntry;
    add(entry("oc get nodes", 0, 1000));
    add(entry("oc delete machine a -n openshift-machine-api", 0, 2000, "scenario-state"));
    // A rendered NotFound changed nothing.
    add(entry("oc delete machine nope -n openshift-machine-api", 1, 2500, "scenario-state"));
    // An error on a model answer proves nothing, so it stays listed.
    add(entry("oc delete machine b -n openshift-machine-api", 1, 3000, "live"));
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      text: async () => '{"output":"ok","exitCode":0}',
    } as Response);
    vi.stubGlobal("fetch", fetchMock);

    render(<Harness />);
    fireEvent.click(screen.getByRole("button", { name: "Run command" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());

    const body = JSON.parse(fetchMock.mock.calls[0][1].body as string);
    expect(body.stateMutated).toBe(true);
    expect(body.mutations).toEqual([
      { command: "oc delete machine a -n openshift-machine-api", at: 2000, rendered: true },
      { command: "oc delete machine b -n openshift-machine-api", at: 3000, rendered: false },
    ]);
    expect(typeof body.clientTime).toBe("number");
  });

  it("leaves out a delete the backend refused before running it", async () => {
    const response = (status: number, body: string) =>
      ({ ok: status < 400, status, text: async () => body }) as Response;
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(response(429, '{"error":"Too many requests"}'))
      .mockResolvedValueOnce(response(200, '{"output":"ok","exitCode":0}'));
    vi.stubGlobal("fetch", fetchMock);
    const DeleteHarness = () => {
      const { executeCommand } = useCommand();
      return (
        <button type="button" onClick={() => void executeCommand("oc delete machine a -n openshift-machine-api", "oc")}>
          Delete
        </button>
      );
    };

    render(<DeleteHarness />);
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(useGameStore.getState().terminalEntries.at(-1)?.mode).toBe("refused"));
    await waitFor(() => expect(useGameStore.getState().isExecuting).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));

    const body = JSON.parse(fetchMock.mock.calls[1][1].body as string);
    expect(body.mutations).toEqual([]);
    expect(body.stateMutated).toBe(false);
  });

  it("cuts a long reported command just past the backend's limit", async () => {
    const patch = `oc patch machine a -n openshift-machine-api --type merge -p '${"x".repeat(5000)}'`;
    useGameStore.getState().addTerminalEntry({
      id: "long",
      command: patch,
      output: "",
      timestamp: 1000,
      exitCode: 0,
      type: "oc",
      mode: "live",
    });
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      text: async () => '{"output":"ok","exitCode":0}',
    } as Response);
    vi.stubGlobal("fetch", fetchMock);

    render(<Harness />);
    fireEvent.click(screen.getByRole("button", { name: "Run command" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());

    const body = JSON.parse(fetchMock.mock.calls[0][1].body as string);
    expect(body.mutations[0].command).toBe(patch.slice(0, 501));
    expect(body.mutations[0].rendered).toBe(false);
  });

  it("reports no mutation for a read-only session", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      text: async () => '{"output":"ok","exitCode":0}',
    } as Response);
    vi.stubGlobal("fetch", fetchMock);

    render(<Harness />);
    fireEvent.click(screen.getByRole("button", { name: "Run command" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());

    const body = JSON.parse(fetchMock.mock.calls[0][1].body as string);
    expect(body.stateMutated).toBe(false);
    expect(body.mutations).toEqual([]);
  });
});
