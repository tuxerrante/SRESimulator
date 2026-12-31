import express from "express";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Scenario } from "../../../shared/types/game";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { generateAiTextMock } = vi.hoisted(() => ({
  generateAiTextMock: vi.fn(),
}));
const storageMocks = vi.hoisted(() => ({
  getSessionStore: vi.fn(),
  sessionGet: vi.fn(),
  releaseAiTurn: vi.fn(),
}));

vi.mock("../lib/ai-runtime", async () => {
  const actual = await vi.importActual<typeof import("../lib/ai-runtime")>("../lib/ai-runtime");
  return {
    ...actual,
    generateAiText: generateAiTextMock,
  };
});

vi.mock("../lib/storage", () => ({
  getSessionStore: storageMocks.getSessionStore,
}));

import { toPlayerScenario } from "../lib/player-scenario";
import { MAX_COMMAND_CHARS, MAX_HISTORY_ENTRIES } from "../../../shared/terminalHistory";
import { commandRouter, resolveCommandHistoryPlaceholders } from "./command";

function createApp() {
  const app = express();
  app.use(express.json());
  app.use("/api/command", commandRouter);
  return app;
}

function makeScenario(): Scenario {
  return {
    id: "scenario_test",
    platform: "openshift",
    title: "Worker Node NotReady",
    difficulty: "easy",
    description: "A worker node has gone NotReady due to DiskPressure",
    incidentTicket: {
      id: "IcM-900327",
      severity: "Sev3",
      title: "Pods stuck Pending after node went NotReady",
      description: "Customer reports pods stuck Pending",
      customerImpact: "Reduced capacity",
      reportedTime: "2026-03-23T10:52:18Z",
      clusterName: "aro-prod-payments-eus2-01",
      region: "eastus2",
    },
    clusterContext: {
      name: "aro-prod-payments-eus2-01",
      version: "4.18.6",
      region: "eastus2",
      nodeCount: 6,
      status: "Degraded",
      recentEvents: [
        "2026-03-27T12:41:03Z Warning NodeHasDiskPressure node/worker-eastus2-2 has disk pressure",
      ],
      alerts: [],
      upgradeHistory: [],
    },
  };
}

async function postJson(
  app: express.Express,
  path: string,
  body: unknown,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const { request } = await import("http");
  return new Promise((resolve, reject) => {
    const server = app.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        server.close();
        reject(new Error("Bad address"));
        return;
      }

      const payload = JSON.stringify(body);
      const req = request(
        {
          hostname: "127.0.0.1",
          port: addr.port,
          path,
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Content-Length": Buffer.byteLength(payload),
          },
        },
        (res) => {
          let data = "";
          res.on("data", (chunk) => (data += chunk));
          res.on("end", () => {
            server.close();
            resolve({
              status: res.statusCode ?? 500,
              body: JSON.parse(data),
            });
          });
        },
      );

      req.on("error", (error) => {
        server.close();
        reject(error);
      });
      req.write(payload);
      req.end();
    });
  });
}

describe("resolveCommandHistoryPlaceholders", () => {
  it("resolves placeholders inside command history entries", () => {
    const resolved = resolveCommandHistoryPlaceholders(
      [{ command: "oc debug node/<worker>", output: "ok", type: "oc" }],
      makeScenario(),
    );
    expect(resolved?.[0]?.command).toBe("oc debug node/worker-eastus2-2");
  });

  it("keeps the newest entries, and only the start of a huge command", () => {
    const entries = Array.from({ length: 30 }, (_, i) => ({ command: `oc get pod p-${i} ${"a".repeat(9000)}` }));
    const resolved = resolveCommandHistoryPlaceholders(entries, makeScenario());
    expect(resolved).toHaveLength(MAX_HISTORY_ENTRIES);
    expect(resolved?.[MAX_HISTORY_ENTRIES - 1]?.command).toBe(entries[29].command.slice(0, MAX_COMMAND_CHARS));
  });
});

describe("POST /api/command", () => {
  const originalEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    originalEnv.AI_MOCK_MODE = process.env.AI_MOCK_MODE;
    originalEnv.AI_PROVIDER = process.env.AI_PROVIDER;
    originalEnv.AI_MODEL = process.env.AI_MODEL;
    originalEnv.AI_AZURE_OPENAI_ENDPOINT = process.env.AI_AZURE_OPENAI_ENDPOINT;
    originalEnv.AI_AZURE_OPENAI_API_KEY = process.env.AI_AZURE_OPENAI_API_KEY;
    originalEnv.AI_AZURE_OPENAI_DEPLOYMENT = process.env.AI_AZURE_OPENAI_DEPLOYMENT;
    originalEnv.AI_MAX_COMMAND_TOKENS = process.env.AI_MAX_COMMAND_TOKENS;
    originalEnv.AI_COMMAND_TIMEOUT_MS = process.env.AI_COMMAND_TIMEOUT_MS;
    process.env.AI_MOCK_MODE = "true";
    generateAiTextMock.mockReset();
    storageMocks.getSessionStore.mockReturnValue({
      get: storageMocks.sessionGet,
      reserveAiTurn: vi.fn().mockResolvedValue("reserved"),
      releaseAiTurn: storageMocks.releaseAiTurn.mockReset().mockResolvedValue(undefined),
      touch: vi.fn(),
    });
    const storedScenario = makeScenario();
    storageMocks.sessionGet.mockResolvedValue({
      token: "session-123",
      platform: "openshift",
      difficulty: "easy",
      scenarioId: storedScenario.id,
      scenarioTitle: "Worker Node NotReady",
      scenarioPayload: JSON.stringify(storedScenario),
      startTime: Date.now(),
      used: false,
      trafficSource: "player",
      identityKind: "anonymous",
      githubUserId: null,
      githubLogin: null,
      anonymousClaimKey: null,
      persistentScoreEligible: false,
    });
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(originalEnv)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  });

  function enableLiveAiRuntime(): void {
    process.env.AI_MOCK_MODE = "false";
    process.env.AI_PROVIDER = "azure-openai";
    process.env.AI_MODEL = "gpt-5.2";
    process.env.AI_AZURE_OPENAI_ENDPOINT = "https://example.openai.azure.com";
    process.env.AI_AZURE_OPENAI_API_KEY = "test-key";
    process.env.AI_AZURE_OPENAI_DEPLOYMENT = "gpt-5.2";
  }

  it("returns mock oc output in mock mode", async () => {
    const app = createApp();
    const res = await postJson(app, "/api/command", {
      sessionToken: "session-123",
      command: "oc get nodes",
      type: "oc",
      scenario: null,
    });

    expect(res.status).toBe(200);
    expect(res.body.exitCode).toBe(0);
    expect(res.body.output).toContain("master-0");
    expect(res.body.output).toContain("mock command received: oc get nodes");
  });

  it("refuses a command over the length limit, and takes one at the limit", async () => {
    const post = (length: number) =>
      postJson(createApp(), "/api/command", {
        sessionToken: "session-123",
        command: "oc get nodes".padEnd(length, "x"),
        type: "oc",
        scenario: null,
      });

    const res = await post(MAX_COMMAND_CHARS + 1);
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("Commands are limited to 4,000 characters.");
    expect((await post(MAX_COMMAND_CHARS)).status).toBe(200);
  });

  it("returns mock kql output in mock mode", async () => {
    const app = createApp();
    const res = await postJson(app, "/api/command", {
      sessionToken: "session-123",
      command: "ClusterLogs | take 10",
      type: "kql",
      scenario: null,
    });

    expect(res.status).toBe(200);
    expect(res.body.output).toContain("TimeGenerated");
  });

  it("returns mock geneva output in mock mode", async () => {
    const app = createApp();
    const res = await postJson(app, "/api/command", {
      sessionToken: "session-123",
      command: "show dashboard",
      type: "geneva",
      scenario: null,
    });

    expect(res.status).toBe(200);
    expect(res.body.output).toContain("Dashboard: Mock Geneva View");
  });

  it("answers as refused when the model repeats the hidden description", async () => {
    enableLiveAiRuntime();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    generateAiTextMock.mockResolvedValue(
      "NOTES\na worker node has gone\n**NotReady** due to DiskPressure",
    );

    const res = await postJson(createApp(), "/api/command", {
      sessionToken: "session-123",
      command: "oc describe node master-0",
      type: "oc",
      scenario: null,
    });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      output: "The simulator could not answer this command and it did not run. Try a different one.",
      exitCode: 1,
      mode: "refused",
      degradedReason: "withheld",
    });
    expect(JSON.stringify(res.body)).not.toContain("has gone");
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("hidden scenario description"));
    expect(JSON.stringify(warn.mock.calls)).not.toContain("has gone");
    // The model answered, so the turn is spent.
    expect(storageMocks.releaseAiTurn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it("answers the player view with the stored scenario in the prompt", async () => {
    enableLiveAiRuntime();
    generateAiTextMock.mockResolvedValue("model answer");
    const scenario = toPlayerScenario(makeScenario());

    const res = await postJson(createApp(), "/api/command", {
      sessionToken: "session-123",
      command: "oc describe node worker-eastus2-2",
      type: "oc",
      scenario,
    });

    expect(res.status).toBe(200);
    expect(res.body.output).toBe("model answer");
    expect(generateAiTextMock.mock.calls[0]?.[0].system).toContain(makeScenario().description);
  });

  it("prints YAML fields in the order of the real tool", async () => {
    enableLiveAiRuntime();
    generateAiTextMock.mockResolvedValue("status: {}\nkind: Route\napiVersion: v1");

    const res = await postJson(createApp(), "/api/command", {
      sessionToken: "session-123",
      command: "oc get route shop -n web -o yaml",
      type: "oc",
      scenario: toPlayerScenario(makeScenario()),
    });

    expect(res.body.output).toBe("apiVersion: v1\nkind: Route\nstatus: {}");
  });

  it("rejects invalid command type", async () => {
    const app = createApp();
    const res = await postJson(app, "/api/command", {
      sessionToken: "session-123",
      command: "test",
      type: "invalid",
      scenario: null,
    });

    expect(res.status).toBe(400);
    expect(res.body.error).toContain("Invalid command type");
    expect(res.body.error).toContain("kubectl");
  });

  it("rejects requests missing session tokens", async () => {
    const app = createApp();
    const res = await postJson(app, "/api/command", {
      command: "oc get nodes",
      type: "oc",
      scenario: null,
    });

    expect(res.status).toBe(400);
    expect(res.body.error).toContain("Session token is required");
  });

  it("rejects malformed scenario payloads", async () => {
    const app = createApp();
    const res = await postJson(app, "/api/command", {
      sessionToken: "session-123",
      command: "oc get nodes",
      type: "oc",
      scenario: { title: "incomplete" },
    });

    expect(res.status).toBe(400);
    expect(res.body.error).toContain("Invalid scenario payload");
  });

  it("accepts commandHistory field without error", async () => {
    const app = createApp();
    const res = await postJson(app, "/api/command", {
      sessionToken: "session-123",
      command: "oc get nodes",
      type: "oc",
      scenario: null,
      commandHistory: [
        { command: "oc get pods", output: "NAME  READY  STATUS\npod-1  1/1  Running", type: "oc" },
      ],
    });

    expect(res.status).toBe(200);
    expect(res.body.exitCode).toBe(0);
  });

  it("returns describe output for oc describe node in mock mode", async () => {
    const app = createApp();
    const res = await postJson(app, "/api/command", {
      sessionToken: "session-123",
      command: "oc describe node master-0",
      type: "oc",
      scenario: null,
    });

    expect(res.status).toBe(200);
    expect(res.body.output).toContain("Name:");
    expect(res.body.output).toContain("Conditions:");
    expect(res.body.output).toContain("master-0");
  });

  it("returns delete confirmation for oc delete in mock mode", async () => {
    const app = createApp();
    const res = await postJson(app, "/api/command", {
      sessionToken: "session-123",
      command: "oc delete machine aro-worker-0",
      type: "oc",
      scenario: null,
    });

    expect(res.status).toBe(200);
    expect(res.body.output).toBe('machine "aro-worker-0" deleted');
  });

  it("handles commandHistory with null/malformed entries without crashing", async () => {
    const app = createApp();
    const res = await postJson(app, "/api/command", {
      sessionToken: "session-123",
      command: "oc get nodes",
      type: "oc",
      scenario: null,
      commandHistory: [
        null,
        { command: 123, output: null, type: "oc" },
        { command: "oc get pods", output: "Running", type: "oc" },
        "not-an-object",
      ],
    });

    expect(res.status).toBe(200);
    expect(res.body.exitCode).toBe(0);
  });

  it("handles commandHistory that is not an array", async () => {
    const app = createApp();
    const res = await postJson(app, "/api/command", {
      sessionToken: "session-123",
      command: "oc get nodes",
      type: "oc",
      scenario: null,
      commandHistory: "invalid",
    });

    expect(res.status).toBe(200);
    expect(res.body.exitCode).toBe(0);
  });

  it("uses the configured max command token budget for live command simulation", async () => {
    enableLiveAiRuntime();
    // Use a non-default value so this proves the env override is read, not the default.
    process.env.AI_MAX_COMMAND_TOKENS = "2048";
    generateAiTextMock.mockResolvedValue("NAME   STATUS\nworker-0 Ready");

    const app = createApp();
    const res = await postJson(app, "/api/command", {
      sessionToken: "session-123",
      command: "oc get nodes",
      type: "oc",
      scenario: makeScenario(),
    });

    expect(res.status).toBe(200);
    expect(res.body.exitCode).toBe(0);
    expect(generateAiTextMock).toHaveBeenCalledTimes(1);
    expect(generateAiTextMock.mock.calls[0]?.[0]?.maxTokens).toBe(2048);
  });

  it("defaults the command token budget to 8192 when AI_MAX_COMMAND_TOKENS is unset", async () => {
    enableLiveAiRuntime();
    delete process.env.AI_MAX_COMMAND_TOKENS;
    generateAiTextMock.mockResolvedValue("NAME   STATUS\nworker-0 Ready");

    const app = createApp();
    const res = await postJson(app, "/api/command", {
      sessionToken: "session-123",
      command: "oc get nodes",
      type: "oc",
      scenario: makeScenario(),
    });

    expect(res.status).toBe(200);
    expect(res.body.exitCode).toBe(0);
    expect(generateAiTextMock).toHaveBeenCalledTimes(1);
    // A generous cap avoids silently truncating unbounded output (oc logs, -o yaml);
    // command latency is bounded by reasoning_effort=low + timeout, not this ceiling.
    expect(generateAiTextMock.mock.calls[0]?.[0]?.maxTokens).toBe(8192);
  });

  it("preserves recent command mutations in late-game history overflow", async () => {
    enableLiveAiRuntime();
    const longOutput = "x".repeat(780);
    const commandHistory = Array.from({ length: 24 }, (_, index) => ({
      command: `oc get machines -n openshift-machine-api batch-${index}`,
      output: `machine-${index} ${longOutput}`,
      type: "oc" as const,
    }));
    commandHistory[23] = {
      command: "oc delete machine worker-eastus2-2",
      output: 'machine.machine.openshift.io "worker-eastus2-2" deleted',
      type: "oc",
    };

    generateAiTextMock.mockImplementation(async (request) => {
      const prompt = String(request.system ?? "");
      return prompt.includes("$ oc delete machine worker-eastus2-2")
        ? "NAME                   STATUS\nworker-eastus2-1        Running"
        : "NAME                   STATUS\nworker-eastus2-1        Running\nworker-eastus2-2        Running";
    });

    const app = createApp();
    const res = await postJson(app, "/api/command", {
      sessionToken: "session-123",
      command: "oc get machines -n openshift-machine-api",
      type: "oc",
      scenario: makeScenario(),
      commandHistory,
    });

    expect(res.status).toBe(200);
    expect(res.body.exitCode).toBe(0);
    expect(String(res.body.output)).toContain("worker-eastus2-1");
    expect(String(res.body.output)).not.toContain("worker-eastus2-2");
  });

  it("says that the command did not run when live generation exceeds the timeout budget", async () => {
    enableLiveAiRuntime();
    process.env.AI_COMMAND_TIMEOUT_MS = "50";
    let aborted = false;
    generateAiTextMock.mockImplementation(
      (request: { signal?: AbortSignal }) =>
        new Promise(() => {
          request?.signal?.addEventListener("abort", () => {
            aborted = true;
          });
        }),
    );

    const app = createApp();
    const res = await postJson(app, "/api/command", {
      sessionToken: "session-123",
      command: "oc describe node master-0",
      type: "oc",
      scenario: null,
    });

    expect(res.status).toBe(200);
    expect(res.body.exitCode).toBe(1);
    // Never the mock cluster, whose names contradict the outputs before it.
    expect(res.body.mode).toBe("refused");
    expect(res.body.degradedReason).toBe("timeout");
    expect(res.body.output).toContain("Run it again");
    expect(res.body.output).not.toContain("delayed synthetic response");
    expect(aborted).toBe(true);
    // The model never answered, so the session does not pay for the turn.
    await vi.waitFor(() => expect(storageMocks.releaseAiTurn).toHaveBeenCalledWith("session-123"));
  });

  it("returns a client-safe generic message when live command generation fails", async () => {
    enableLiveAiRuntime();
    generateAiTextMock.mockRejectedValue(
      new Error("Azure OpenAI request failed (429): leaked upstream diagnostics")
    );

    const app = createApp();
    const res = await postJson(app, "/api/command", {
      sessionToken: "session-123",
      command: "oc get nodes",
      type: "oc",
      scenario: makeScenario(),
    });

    expect(res.status).toBe(500);
    expect(res.body.error).toBe("Command simulation failed");
  });
  it("renders key OpenShift diagnostics from scenario state without the model", async () => {
    enableLiveAiRuntime();
    const scenario = JSON.parse(
      readFileSync(
        join(__dirname, "../../../scenarios/openshift/easy/master-node-deleted.json"),
        "utf8",
      ).replace(/\{\{(?:minutesAgo|daysAgo):\d+\}\}/g, "2026-12-12T12:00:00.000Z"),
    ) as Scenario;
    storageMocks.sessionGet.mockResolvedValue({
      ...(await storageMocks.sessionGet()),
      scenarioId: scenario.id,
      scenarioTitle: scenario.title,
      scenarioPayload: JSON.stringify(scenario),
    });

    const app = createApp();
    const pods = await postJson(app, "/api/command", {
      sessionToken: "session-123",
      command: "oc get pods -n openshift-etcd -l app=etcd",
      type: "oc",
      scenario,
    });
    const members = await postJson(app, "/api/command", {
      sessionToken: "session-123",
      command: "oc rsh -n openshift-etcd etcd-ocp-prod-eastus2-04-x7k2p-master-0 etcdctl endpoint health --cluster",
      type: "oc",
      scenario,
    });

    expect(pods.status).toBe(200);
    expect(pods.body).toMatchObject({ exitCode: 0, mode: "scenario-state" });
    expect(String(pods.body.output)).toMatch(/^etcd-ocp-prod-eastus2-04-x7k2p-master-1\s+5\/5\s+Running/m);
    expect(String(pods.body.output)).not.toContain("master-2");
    expect(members.body).toMatchObject({ exitCode: 1, mode: "scenario-state" });
    expect(String(members.body.output)).toContain("Error: unhealthy cluster");
    expect(generateAiTextMock).not.toHaveBeenCalled();
    expect(storageMocks.releaseAiTurn).not.toHaveBeenCalled();
  });

  it("hands diagnostics to the model once the client reports a state change", async () => {
    enableLiveAiRuntime();
    generateAiTextMock.mockResolvedValue("NAME   PHASE\nmaster-2   Deleting");
    const scenario = JSON.parse(
      readFileSync(
        join(__dirname, "../../../scenarios/openshift/easy/master-node-deleted.json"),
        "utf8",
      ).replace(/\{\{(?:minutesAgo|daysAgo):\d+\}\}/g, "2026-12-12T12:00:00.000Z"),
    ) as Scenario;
    storageMocks.sessionGet.mockResolvedValue({
      ...(await storageMocks.sessionGet()),
      scenarioId: scenario.id,
      scenarioTitle: scenario.title,
      scenarioPayload: JSON.stringify(scenario),
    });

    const res = await postJson(createApp(), "/api/command", {
      sessionToken: "session-123",
      command: "oc get machines -n openshift-machine-api",
      type: "oc",
      scenario,
      commandHistory: [],
      stateMutated: true,
    });

    expect(res.status).toBe(200);
    expect(res.body.mode).not.toBe("scenario-state");
    expect(generateAiTextMock).toHaveBeenCalledTimes(1);
  });

  describe("deterministic machine deletion", () => {
    async function openshiftEasy() {
      enableLiveAiRuntime();
      generateAiTextMock.mockResolvedValue("model answer");
      const scenario = JSON.parse(
        readFileSync(
          join(__dirname, "../../../scenarios/openshift/easy/master-node-deleted.json"),
          "utf8",
        ).replace(/\{\{(?:minutesAgo|daysAgo):\d+\}\}/g, "2026-12-12T12:00:00.000Z"),
      ) as Scenario;
      storageMocks.sessionGet.mockResolvedValue({
        ...(await storageMocks.sessionGet()),
        scenarioId: scenario.id,
        scenarioTitle: scenario.title,
        scenarioPayload: JSON.stringify(scenario),
      });
      return scenario;
    }
    const failed = "ocp-prod-eastus2-04-x7k2p-master-2";
    const deleteCommand = `oc delete machine ${failed} -n openshift-machine-api`;

    it("answers the delete and the next read from scenario state without the model", async () => {
      const scenario = await openshiftEasy();
      const deleted = await postJson(createApp(), "/api/command", {
        sessionToken: "session-123",
        command: deleteCommand,
        type: "oc",
        scenario,
        commandHistory: [],
      });
      expect(deleted.body.mode).toBe("scenario-state");
      expect(deleted.body.output).toBe(`machine.machine.openshift.io "${failed}" deleted`);

      const clientNow = Date.now() + 3_600_000; // a client clock an hour ahead
      const read = await postJson(createApp(), "/api/command", {
        sessionToken: "session-123",
        command: "oc get machines -n openshift-machine-api",
        type: "oc",
        scenario,
        commandHistory: [],
        stateMutated: true,
        mutations: [{ command: deleteCommand, at: clientNow - 1_000, rendered: true }],
        clientTime: clientNow,
      });
      expect(read.body.mode).toBe("scenario-state");
      expect(read.body.output).toMatch(new RegExp(`${failed}\\s+Deleting`));
      expect(generateAiTextMock).not.toHaveBeenCalled();
    });

    it("hands the session to the model once a mutation is not modelled", async () => {
      const scenario = await openshiftEasy();
      const res = await postJson(createApp(), "/api/command", {
        sessionToken: "session-123",
        command: "oc get machines -n openshift-machine-api",
        type: "oc",
        scenario,
        commandHistory: [],
        stateMutated: true,
        mutations: [{ command: "oc adm cordon worker-1", at: Date.now() - 1000, rendered: true }],
        clientTime: Date.now(),
      });
      expect(res.body.mode).not.toBe("scenario-state");
      expect(generateAiTextMock).toHaveBeenCalledTimes(1);
    });

    it("replays a reported delete typed with a placeholder", async () => {
      const scenario = await openshiftEasy();
      const res = await postJson(createApp(), "/api/command", {
        sessionToken: "session-123",
        command: "oc get machines -n openshift-machine-api",
        type: "oc",
        scenario,
        commandHistory: [],
        stateMutated: true,
        mutations: [
          { command: "oc delete machine <machine-name> -n openshift-machine-api", at: Date.now() - 1_000, rendered: true },
        ],
        clientTime: Date.now(),
      });
      expect(res.body.mode).toBe("scenario-state");
      expect(res.body.output).toMatch(new RegExp(`${failed}\\s+Deleting`));
    });

    it("gives the model the replayed state when it answers a command the renderer does not", async () => {
      const scenario = await openshiftEasy();
      await postJson(createApp(), "/api/command", {
        sessionToken: "session-123",
        command: "oc get machines -n openshift-machine-api -o yaml",
        type: "oc",
        scenario,
        commandHistory: [],
        stateMutated: true,
        mutations: [{ command: deleteCommand, at: Date.now() - 12_000, rendered: true }],
        clientTime: Date.now(),
      });
      expect(generateAiTextMock).toHaveBeenCalledTimes(1);
      const system = generateAiTextMock.mock.calls[0]?.[0]?.system as string;
      expect(system).toContain("Cluster state as the deterministic tables show it");
      expect(system).toMatch(/Provisioned/);
    });

    it("keeps the deletions before an oversized mutation and hands the rest to the model", async () => {
      const scenario = await openshiftEasy();
      const patch = `oc patch machine x -n openshift-machine-api --type merge -p '${"x".repeat(600)}'`;
      const mutations = [
        { command: deleteCommand, at: Date.now() - 12_000, rendered: true },
        { command: patch, at: Date.now() - 6_000, rendered: true },
      ];
      const read = await postJson(createApp(), "/api/command", {
        sessionToken: "session-123",
        command: "oc get machines -n openshift-machine-api",
        type: "oc",
        scenario,
        commandHistory: [],
        stateMutated: true,
        mutations,
        clientTime: Date.now(),
      });
      expect(read.body.mode).not.toBe("scenario-state");
      const system = generateAiTextMock.mock.calls[0]?.[0]?.system as string;
      expect(system).toContain("Cluster state as the deterministic tables show it");
      expect(system).toMatch(/Provisioned/);
    });

    it("does not resurrect a deleted Machine in mock answers", async () => {
      const scenario = await openshiftEasy();
      const request = {
        sessionToken: "session-123",
        // A flag the renderer does not take, so the mock or the model answers.
        command: `oc describe machine ${failed} -n openshift-machine-api --show-events=false`,
        type: "oc",
        scenario,
        commandHistory: [],
        stateMutated: true,
        mutations: [{ command: deleteCommand, at: Date.now() - 200_000, rendered: true }],
        clientTime: Date.now(),
      };
      const notFound = `Error from server (NotFound): machines.machine.openshift.io "${failed}" not found`;

      process.env.AI_MOCK_MODE = "true";
      const rendered = await postJson(createApp(), "/api/command", {
        ...request,
        command: `oc describe machine ${failed} -n openshift-machine-api`,
      });
      expect(rendered.body).toMatchObject({ mode: "scenario-state", output: notFound, exitCode: 1 });
      const mock = await postJson(createApp(), "/api/command", request);
      expect(mock.body.mode).toBe("mock");
      expect(mock.body.output).toBe(notFound);
      // Without a name, describe is not a lookup of a missing Machine.
      const unnamed = await postJson(createApp(), "/api/command", {
        ...request,
        command: "oc describe machine -n openshift-machine-api",
      });
      expect(unnamed.body.output).not.toContain("NotFound");
    });

    it("ignores a malformed mutation list and trusts the flag", async () => {
      const scenario = await openshiftEasy();
      const res = await postJson(createApp(), "/api/command", {
        sessionToken: "session-123",
        command: "oc get machines -n openshift-machine-api",
        type: "oc",
        scenario,
        commandHistory: [],
        stateMutated: true,
        mutations: [{ command: 42, at: "now", rendered: true }],
      });
      expect(res.body.mode).not.toBe("scenario-state");
    });
  });
});
