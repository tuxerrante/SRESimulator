import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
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

  it("sends an earlier output long enough to repeat its names", async () => {
    const long = `${"x".repeat(1_900)} orders-api-7c9d5f6b8-x2k4p ${"x".repeat(1_900)}`;
    const base = { timestamp: 1000, exitCode: 0, type: "oc" as const };
    useGameStore.getState().addTerminalEntry({ ...base, id: "a", command: "oc get pods", output: long });
    useGameStore.getState().addTerminalEntry({ ...base, id: "b", command: "oc logs a", output: "y".repeat(9_000) });
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, text: async () => '{"output":"ok","exitCode":0}' });
    vi.stubGlobal("fetch", fetchMock);

    render(<Harness />);
    fireEvent.click(screen.getByRole("button", { name: "Run command" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());

    const [pods, logs] = JSON.parse(fetchMock.mock.calls[0][1].body as string).commandHistory;
    expect(pods.output).toBe(long);
    expect(logs.output.length).toBeLessThanOrEqual(4_000);
    expect(logs.output).toContain("...(truncated)");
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

describe("useCommand repeated reads", () => {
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

  const answer = (body: Record<string, unknown>) =>
    ({ ok: true, status: 200, text: async () => JSON.stringify(body) }) as Response;

  function CommandHarness({ commands }: { commands: string[] }) {
    const { executeCommand } = useCommand();
    return (
      <>
        {commands.map((command) => (
          <button key={command} type="button" onClick={() => void executeCommand(command, "oc")}>
            {command}
          </button>
        ))}
      </>
    );
  }

  async function run(command: string, entries: number) {
    fireEvent.click(screen.getByRole("button", { name: command }));
    await waitFor(() => expect(useGameStore.getState().terminalEntries.length).toBe(entries));
    await waitFor(() => expect(useGameStore.getState().isExecuting).toBe(false));
  }

  it("repeats the model's answer to the same read without asking again", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(answer({ output: "first answer", exitCode: 0 }))
      .mockResolvedValue(answer({ output: "different answer", exitCode: 0 }));
    vi.stubGlobal("fetch", fetchMock);
    const read = "oc get events -n openshift-machine-api";

    render(<CommandHarness commands={[read]} />);
    await run(read, 1);
    await run(read, 2);
    await run(read, 3);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const entries = useGameStore.getState().terminalEntries;
    expect(entries.map((entry) => entry.output)).toEqual(["first answer", "first answer", "first answer"]);
    expect(entries.map((entry) => entry.mode)).toEqual([undefined, "replay", "replay"]);
    expect(useGameStore.getState().commandCount).toBe(3);
  });

  it("asks again after a state change and never repeats a state-changing command", async () => {
    const fetchMock = vi.fn().mockResolvedValue(answer({ output: "ok", exitCode: 0 }));
    vi.stubGlobal("fetch", fetchMock);
    const read = "oc get machines -A";
    const change = "oc delete pod web-1 -n app";

    render(<CommandHarness commands={[read, change]} />);
    await run(read, 1);
    await run(change, 2);
    await run(read, 3);
    await run(change, 4);

    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it("asks again to verify a fix the mutation report does not classify", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(answer({ output: "worker-1 NotReady", exitCode: 0 }))
      .mockResolvedValueOnce(answer({ output: "fixed", exitCode: 0 }))
      .mockResolvedValue(answer({ output: "worker-1 Ready", exitCode: 0 }));
    vi.stubGlobal("fetch", fetchMock);
    const read = "oc describe node worker-1";
    const fix = "oc debug node/worker-1 -- chroot /host chmod 644 /etc/kubernetes/kubelet.conf";

    render(<CommandHarness commands={[read, fix]} />);
    await run(read, 1);
    await run(fix, 2);
    await run(read, 3);

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(useGameStore.getState().terminalEntries.at(-1)?.output).toBe("worker-1 Ready");
  });

  it("asks a repeated read again after a change that is not made with oc", async () => {
    const fetchMock = vi.fn().mockImplementation(async () => answer({ output: "ContainerCreating", exitCode: 0 }));
    vi.stubGlobal("fetch", fetchMock);
    const commands = ["helm rollback web 3 -n shop", "oc get pods -n shop"];
    render(<CommandHarness commands={commands} />);
    await run(commands[0], 1);
    await run(commands[1], 2);
    await run(commands[1], 3);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("replays across other known reads but never a streaming or chained read", async () => {
    const fetchMock = vi.fn().mockResolvedValue(answer({ output: "ok", exitCode: 0 }));
    vi.stubGlobal("fetch", fetchMock);
    const read = "oc get nodes | grep worker";
    const other = "oc -n openshift-machine-api get machines";
    const watch = "oc get machines -w";
    const chained = "oc get csr -o name | xargs oc adm certificate approve";

    render(<CommandHarness commands={[read, other, watch, chained]} />);
    await run(read, 1);
    await run(other, 2);
    await run(read, 3);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    await run(watch, 4);
    await run(watch, 5);
    await run(chained, 6);
    await run(chained, 7);
    expect(fetchMock).toHaveBeenCalledTimes(6);
  });

  it("asks again while a recent state change can still move the cluster on its own", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(answer({ output: "Phase: Provisioning", exitCode: 0 }))
      .mockResolvedValue(answer({ output: "Phase: Running", exitCode: 0 }));
    vi.stubGlobal("fetch", fetchMock);
    const read = "oc describe machine aro-worker-new -n openshift-machine-api";
    const deletedAt = Date.now() - 60_000;
    useGameStore.getState().addTerminalEntry({
      id: "delete",
      command: "oc delete machine aro-worker-1 -n openshift-machine-api",
      output: "deleted",
      timestamp: deletedAt,
      exitCode: 0,
      type: "oc",
      mode: "scenario-state",
    });

    render(<CommandHarness commands={[read]} />);
    await run(read, 2);
    await run(read, 3);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(useGameStore.getState().terminalEntries.at(-1)?.output).toBe("Phase: Running");

    // Once the deletion is older than the settle window, the read is asked once
    // more, so that it cannot stay on a phase in between, and then replays.
    const later = vi.spyOn(Date, "now").mockReturnValue(deletedAt + 5 * 60_000);
    try {
      await run(read, 4);
      await run(read, 5);
    } finally {
      later.mockRestore();
    }
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(useGameStore.getState().terminalEntries.at(-1)?.mode).toBe("replay");
  });

  it("reports what others changed, and asks a repeated read again after it", async () => {
    const fetchMock = vi.fn().mockImplementation(async () => answer({ output: "ok", exitCode: 0 }));
    vi.stubGlobal("fetch", fetchMock);
    const read = "oc get pods -n shop";
    const reply = (content: string, extra = {}) =>
      act(() =>
        useGameStore.getState().addMessage({ id: content, role: "assistant", content, timestamp: Date.now(), ...extra }),
      );
    const sent = (call: number) => JSON.parse(fetchMock.mock.calls[call][1].body as string);

    render(<CommandHarness commands={[read]} />);
    await run(read, 1);
    reply("Cut off [CHANGED:not real]", { failed: true });
    await run(read, 2);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(sent(0)).toMatchObject({ outsideChanges: [], mutations: [], stateMutated: false, clusterChanged: false });

    reply("Merged. [CHANGED:deploy/web has 3 replicas]");
    // Asked again as long as the change can still move the cluster.
    await run(read, 3);
    await run(read, 4);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(sent(1)).toMatchObject({
      outsideChanges: ["deploy/web has 3 replicas"],
      mutations: [{ command: "", rendered: false }],
      stateMutated: true,
      clusterChanged: true,
    });
  });

  it("reports a change for the rest of the session, with an error line in its output too, but not a dry run", async () => {
    const fetchMock = vi.fn().mockImplementation(async () => answer({ output: "ok", exitCode: 0 }));
    vi.stubGlobal("fetch", fetchMock);
    const ran = (command: string, output: string, count = 1) =>
      act(() => {
        for (let i = 0; i < count; i++)
          useGameStore.getState().addTerminalEntry({ id: crypto.randomUUID(), command, output, timestamp: i + 1, exitCode: 0, type: "oc" });
      });
    const changed = (call: number) => JSON.parse(fetchMock.mock.calls[call][1].body as string).clusterChanged;

    render(<CommandHarness commands={["oc get pods", "oc get nodes"]} />);
    ran("oc delete pod web-1 --dry-run=client", "deleted (dry run)");
    await run("oc get pods", 2);
    expect(changed(0)).toBe(false);

    ran("helm upgrade web ./chart --wait", "Error: timed out waiting for the condition");
    ran("oc get co", "ok", 30);
    await run("oc get nodes", 34);
    expect(changed(1)).toBe(true);
  });

  it("charges the efficiency penalty for distinct commands only, once per count", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(answer({ output: "ok", exitCode: 0, mode: "scenario-state" })));
    const reads = ["oc get machines -A", "oc get nodes", "oc get co", "oc get pods -A", "oc get events -A", "oc get mcp"];

    render(<CommandHarness commands={reads} />);
    let entries = 0;
    for (const read of reads.slice(0, 5)) await run(read, ++entries);
    // Polling the same read is free.
    for (let poll = 0; poll < 4; poll++) await run(reads[0], ++entries);
    await run(reads[5], ++entries);

    const penalties = useGameStore
      .getState()
      .scoringEvents.filter((event) => event.reason.startsWith("More than 5 commands"));
    expect(penalties.map((event) => event.reason)).toEqual(["More than 5 commands of your own (6 so far)"]);
    expect(useGameStore.getState().commandCount).toBe(10);
  });

  it("charges the penalty when the command that reaches the count fails to send", async () => {
    const ok = answer({ output: "ok", exitCode: 0, mode: "scenario-state" });
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(ok)
        .mockResolvedValueOnce(ok)
        .mockResolvedValueOnce(ok)
        .mockResolvedValueOnce(ok)
        .mockResolvedValueOnce(ok)
        .mockRejectedValueOnce(new Error("network down")),
    );
    const reads = ["oc get machines -A", "oc get nodes", "oc get co", "oc get pods -A", "oc get events -A", "oc get mcp"];

    render(<CommandHarness commands={reads} />);
    let entries = 0;
    for (const read of reads) await run(read, ++entries);

    expect(useGameStore.getState().terminalEntries.at(-1)?.exitCode).toBe(1);
    const penalties = useGameStore
      .getState()
      .scoringEvents.filter((event) => event.reason.startsWith("More than 5 commands"));
    expect(penalties.map((event) => event.reason)).toEqual(["More than 5 commands of your own (6 so far)"]);
  });

  it("penalizes commands run during the Reading phase once", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(answer({ output: "ok", exitCode: 0, mode: "scenario-state" })));
    const reads = ["oc get machines -A", "oc get nodes", "oc get co"];

    render(<CommandHarness commands={reads} />);
    let entries = 0;
    for (const read of reads) await run(read, ++entries);

    const reading = useGameStore
      .getState()
      .scoringEvents.filter((event) => event.reason === "Ran commands during Reading phase");
    expect(reading).toHaveLength(1);
  });

  it("takes no points for the mentor's own ideas, only for what the player asked for", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(answer({ output: "ok", exitCode: 0, mode: "scenario-state" })));
    const ideas = ["oc get machines -A", "oc get nodes", "oc get co", "oc get pods -A", "oc get events -A", "oc get mcp"];
    const { addMessage } = useGameStore.getState();
    addMessage({
      id: "a", role: "assistant", timestamp: 0,
      content: ideas.map((command) => `\`\`\`oc\n${command}\n\`\`\``).join("\n"),
    });
    render(<CommandHarness commands={ideas} />);
    let entries = 0;
    for (const idea of ideas) await run(idea, ++entries);
    expect(useGameStore.getState().scoringEvents).toEqual([]);

    // The same first command, asked for by the player, costs what it always did.
    act(() => {
      useGameStore.getState().startGame(createScenario(), "session-token");
      useGameStore.getState().addMessage({ id: "u", role: "user", timestamp: 0, content: "run oc get machine please" });
      useGameStore.getState().addMessage({
        id: "a", role: "assistant", timestamp: 0, content: "```oc\noc get machines -A\n```",
      });
    });
    await run(ideas[0], 1);
    expect(useGameStore.getState().scoringEvents.map(({ points }) => points)).toEqual([5, 3]);
  });

  it("charges a command that never ran nothing, and the next one that does run in full", async () => {
    const refusal = (status: number) =>
      ({ ok: false, status, text: async () => '{"error":"Please retry later."}' }) as Response;
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(answer({ output: "It did not run.", exitCode: 1, mode: "refused", degradedReason: "withheld" }))
        .mockResolvedValueOnce(refusal(429))
        .mockResolvedValueOnce(refusal(503))
        .mockResolvedValueOnce(answer({ output: "ok", exitCode: 0, mode: "live" })),
    );
    const reads = ["oc get machines -A", "oc get nodes", "oc get co", "oc get pods -A"];

    render(<CommandHarness commands={reads} />);
    let entries = 0;
    for (const read of reads.slice(0, 3)) await run(read, ++entries);
    expect(useGameStore.getState().scoringEvents).toEqual([]);
    expect(useGameStore.getState().commandCount).toBe(0);

    await run(reads[3], ++entries);
    expect(useGameStore.getState().scoringEvents.map((event) => event.reason)).toEqual([
      "Ran commands without checking dashboard first",
      "Ran commands during Reading phase",
    ]);
    expect(useGameStore.getState().commandCount).toBe(1);
  });

  it("asks again when the earlier answer was rendered, mocked or failed", async () => {
    const read = "oc get nodes";
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(answer({ output: "rendered", exitCode: 0, mode: "scenario-state" }))
      .mockResolvedValueOnce(answer({ output: "fallback", exitCode: 0, mode: "mock" }))
      .mockResolvedValueOnce({ ok: false, status: 502, text: async () => "bad gateway" } as Response)
      .mockResolvedValue(answer({ output: "model", exitCode: 0 }));
    vi.stubGlobal("fetch", fetchMock);

    render(<CommandHarness commands={[read]} />);
    for (let entries = 1; entries <= 4; entries++) await run(read, entries);

    expect(fetchMock).toHaveBeenCalledTimes(4);
  });
});
