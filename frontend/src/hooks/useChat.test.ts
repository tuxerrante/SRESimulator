import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  ACTOR_REF_HEADER,
  GAME_SESSION_REF_HEADER,
  REQUEST_ID_HEADER,
} from "@shared/telemetry/constants";
import type { Scenario } from "@shared/types/game";
import { useGameStore } from "@/stores/gameStore";
import { buildTelemetryHeaders } from "@/lib/telemetry/request-context";
import { captureFrontendError } from "@/lib/telemetry/capture";
import { useChat } from "./useChat";

vi.mock("@/lib/telemetry/request-context", () => ({
  buildTelemetryHeaders: vi.fn(),
}));

vi.mock("@/lib/telemetry/capture", () => ({
  captureFrontendError: vi.fn(),
}));

const storage = new Map<string, string>();

const localStorageMock: Storage = {
  getItem(key: string) {
    return storage.get(key) ?? null;
  },
  setItem(key: string, value: string) {
    storage.set(key, value);
  },
  removeItem(key: string) {
    storage.delete(key);
  },
  clear() {
    storage.clear();
  },
  key(index: number) {
    return [...storage.keys()][index] ?? null;
  },
  get length() {
    return storage.size;
  },
};

function createScenario(): Scenario {
  return {
    id: "scenario-1",
    platform: "openshift",
    title: "Test scenario",
    difficulty: "easy",
    description: "Test description",
    incidentTicket: {
      id: "INC-1",
      severity: "Sev2",
      title: "Broken cluster",
      description: "Test incident",
      customerImpact: "Users impacted",
      reportedTime: "2026-05-08T12:00:00Z",
      clusterName: "cluster-a",
      region: "westeurope",
    },
    clusterContext: {
      name: "cluster-a",
      version: "4.18",
      region: "westeurope",
      nodeCount: 3,
      status: "Degraded",
      recentEvents: [],
      alerts: [],
      upgradeHistory: [],
    },
  };
}

describe("useChat", () => {
  beforeEach(() => {
    Object.defineProperty(globalThis, "localStorage", {
      value: localStorageMock,
      writable: true,
      configurable: true,
    });
    localStorageMock.clear();
    useGameStore.getState().resetGame();
    vi.restoreAllMocks();
    vi.mocked(buildTelemetryHeaders).mockResolvedValue({
      [REQUEST_ID_HEADER]: "req-123",
      [ACTOR_REF_HEADER]: "actor-123",
      [GAME_SESSION_REF_HEADER]: "gsr-123",
    });
  });

  it("captures safe telemetry when the chat request fails", async () => {
    const networkError = new Error("network down");
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(networkError));

    useGameStore.getState().startGame(createScenario(), "session-raw-token");

    const { result } = renderHook(() => useChat());

    await act(async () => {
      await result.current.sendMessage("check the cluster");
    });

    expect(captureFrontendError).toHaveBeenCalledWith(networkError, {
      feature: "chat",
      phase: "reading",
      difficulty: "easy",
      platform: "openshift",
      requestId: "req-123",
      actorRef: "actor-123",
      gameSessionRef: "gsr-123",
    });
    expect(useGameStore.getState().messages.at(-1)?.content).toBe(
      "Error: network down. Please try again.",
    );
  });

  it("falls back to a generic chat error when upstream message normalizes empty", async () => {
    const noisyError = new Error("...  !!!");
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(noisyError));

    useGameStore.getState().startGame(createScenario(), "session-raw-token");

    const { result } = renderHook(() => useChat());

    await act(async () => {
      await result.current.sendMessage("check the cluster");
    });

    expect(useGameStore.getState().messages.at(-1)?.content).toBe(
      "Error: Something went wrong. Please try again.",
    );
  });

  it("sends the terminal the player sees and the session's state changes with each message", async () => {
    const fetchMock = vi.fn().mockRejectedValue(new Error("network down"));
    vi.stubGlobal("fetch", fetchMock);
    useGameStore.getState().startGame(createScenario(), "session-raw-token");
    const add = useGameStore.getState().addTerminalEntry;
    const now = Date.now();
    add({
      id: "1",
      command: "oc get nodes",
      output: `${"z".repeat(1_000)}Events: DiskPressure`,
      timestamp: now - 60_000,
      exitCode: 0,
      type: "oc",
    });
    add({
      id: "2",
      command: "oc delete machine m-2 -n openshift-machine-api",
      output: 'machine.machine.openshift.io "m-2" deleted',
      timestamp: now - 30_000,
      exitCode: 0,
      type: "oc",
      mode: "scenario-state",
    });
    add({
      id: "3",
      command: "oc get machines -n openshift-machine-api -w",
      output: "NAME PHASE",
      timestamp: now - 20_000,
      exitCode: 0,
      type: "oc",
      mode: "scenario-state",
      // Stopped after the first row: the second never printed.
      watch: {
        events: [
          { afterMs: 1_000, line: "m-3 Provisioning" },
          { afterMs: 15_000, line: "m-3 Running" },
        ],
        durationMs: 60_000,
        stoppedAt: now - 10_000,
      },
    });

    const { result } = renderHook(() => useChat());
    await act(async () => {
      await result.current.sendMessage("I deleted the failed machine");
    });

    const body = JSON.parse(fetchMock.mock.calls[0][1].body as string);
    expect(body.commandHistory).toEqual([
      {
        command: "oc get nodes",
        output: `${"z".repeat(392)}\n...(truncated)\n${"z".repeat(372)}Events: DiskPressure`,
        type: "oc",
        exitCode: 0,
      },
      {
        command: "oc delete machine m-2 -n openshift-machine-api",
        output: 'machine.machine.openshift.io "m-2" deleted',
        type: "oc",
        exitCode: 0,
        mode: "scenario-state",
      },
      {
        command: "oc get machines -n openshift-machine-api -w",
        output: "NAME PHASE",
        type: "oc",
        exitCode: 0,
        mode: "scenario-state",
        watchRows: ["m-3 Provisioning"],
      },
    ]);
    expect(body.stateMutated).toBe(true);
    expect(body.mutations).toEqual([
      { command: "oc delete machine m-2 -n openshift-machine-api", at: now - 30_000, rendered: true },
    ]);
    expect(typeof body.clientTime).toBe("number");
  });
});
