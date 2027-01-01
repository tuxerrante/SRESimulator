import express from "express";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  captureBackendRouteError: vi.fn(),
  getAiReadiness: vi.fn(),
  shouldDegradeOnQuotaExhausted: vi.fn(),
  generateMockCommandOutput: vi.fn(),
  generateAiText: vi.fn(),
  buildScenarioContext: vi.fn(),
  buildSimNow: vi.fn(),
  buildCommandSystemPrompt: vi.fn(),
  resolveAngleBracketPlaceholders: vi.fn(),
  getSessionStore: vi.fn(),
  sessionGet: vi.fn(),
  reserveAiTurn: vi.fn(),
  releaseAiTurn: vi.fn(),
  touch: vi.fn(),
  reserveOptionalAiRequest: vi.fn(),
  chargeAiBudget: vi.fn(),
}));

// The stub is the seam this suite drives; everything else stays real.
// `rejectWithAiBudgetRefusal` in particular writes the refusal body the
// tests below read off the wire -- stubbing it would assert the route calls
// something, which is a weaker claim than the client getting a usable answer.
vi.mock("../lib/ai-budget", async () => {
  const actual = await vi.importActual<typeof import("../lib/ai-budget")>(
    "../lib/ai-budget",
  );
  return {
    ...actual,
    chargeAiBudget: mocks.chargeAiBudget,
    reserveOptionalAiRequest: mocks.reserveOptionalAiRequest,
  };
});

vi.mock("../lib/ai-config", () => ({
  getAiReadiness: mocks.getAiReadiness,
  shouldDegradeOnQuotaExhausted: mocks.shouldDegradeOnQuotaExhausted,
}));

vi.mock("../lib/mock-ai", () => ({
  generateMockCommandOutput: mocks.generateMockCommandOutput,
}));

vi.mock("../lib/ai-runtime", async () => {
  const actual = await vi.importActual<typeof import("../lib/ai-runtime")>("../lib/ai-runtime");
  return {
    ...actual,
    generateAiText: mocks.generateAiText,
  };
});

vi.mock("../lib/prompts/command", () => ({
  buildScenarioContext: mocks.buildScenarioContext,
  buildSimNow: mocks.buildSimNow,
  buildCommandSystemPrompt: mocks.buildCommandSystemPrompt,
  commandNote: (command: string, platform: string) => `[note on ${command} for ${platform}]`,
  scenarioFacts: (_: unknown, history?: unknown[], changedEarlier?: boolean) =>
    `[facts, ${history?.length ?? 0} commands, changed: ${changedEarlier}]`,
}));

vi.mock("../lib/prompts/scenario-resources", () => ({
  resolveAngleBracketPlaceholders: mocks.resolveAngleBracketPlaceholders,
}));

vi.mock("../lib/telemetry/capture", () => ({
  captureBackendRouteError: mocks.captureBackendRouteError,
}));

vi.mock("../lib/storage", () => ({
  getSessionStore: mocks.getSessionStore,
}));

import { aiRateLimit } from "../lib/rate-limit";
import { AiQuotaExhaustedError, AiThrottledError } from "../lib/ai-runtime";
import { SESSION_EXPIRED_MESSAGE } from "../lib/session-limits";
import { commandRouter } from "./command";

async function close(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => {
      if (error) {
        reject(error);
        return;
      }

      resolve();
    });
  });
}

/**
 * The client-facing half of a refusal, asserted whole rather than field by
 * field.
 *
 * A bare `{ error }` 429 here is indistinguishable from the per-identity
 * limiter's 429, whose advice is "retry in a moment" -- against a cap that
 * only clears at midnight UTC. The fields below are what let a client tell
 * the two apart and wait the right amount of time, and the header is what
 * lets the frontend react without parsing a body.
 */
/**
 * The other refusal, which must not read as the first one.
 *
 * A store outage spent nothing and observed nothing, so telling the client to
 * come back tomorrow would outlast a blip by most of a day. 503 plus a
 * one-minute `Retry-After` is the middleware's own answer to the same cause,
 * and the route has to match it.
 */
async function expectBudgetUnavailableRefusal(response: Response): Promise<void> {
  expect(response.status).toBe(503);
  expect(response.headers.get("x-sresim-ai-budget")).toBe("store-unavailable");

  const body = (await response.json()) as Record<string, unknown>;
  expect(body).toMatchObject({
    error: "The shared AI budget cannot be checked right now. Please retry shortly.",
    code: "ai_budget_unavailable",
    retryAfterSeconds: 60,
    degraded: false,
  });
  expect(body).not.toHaveProperty("resetAt");
  expect(response.headers.get("retry-after")).toBe("60");
}

async function expectDailyBudgetRefusal(response: Response): Promise<void> {
  expect(response.status).toBe(429);
  expect(response.headers.get("x-sresim-ai-budget")).toBe("daily-exhausted");

  const body = (await response.json()) as Record<string, unknown>;
  expect(body).toMatchObject({
    error: "The shared AI budget for today is spent. Please try again tomorrow.",
    code: "ai_budget_exhausted",
    scope: "daily",
    degraded: false,
  });

  const retryAfterSeconds = body.retryAfterSeconds;
  expect(typeof retryAfterSeconds).toBe("number");
  expect(retryAfterSeconds as number).toBeGreaterThan(0);
  expect(retryAfterSeconds as number).toBeLessThanOrEqual(86_400);
  expect(response.headers.get("retry-after")).toBe(String(retryAfterSeconds));

  // The daily scope is the UTC calendar day, so the reset is midnight UTC --
  // derived, because a route refusing the request may hold no window state.
  const resetAt = body.resetAt as string;
  expect(resetAt).toMatch(/^\d{4}-\d{2}-\d{2}T00:00:00\.000Z$/);
  expect(Date.parse(resetAt)).toBeGreaterThan(Date.now());
}

describe("commandRouter", () => {
  beforeEach(() => {
    const sessionScenario = {
      id: "scenario_test_easy",
      platform: "openshift",
      title: "Test Scenario",
      difficulty: "easy",
      description: "Test scenario description",
      incidentTicket: {
        id: "IcM-TEST",
        severity: "Sev3",
        title: "Ticket title",
        description: "Ticket description",
        customerImpact: "Low",
        reportedTime: "2026-05-01T10:00:00.000Z",
        clusterName: "cluster-test",
        region: "eastus",
      },
      clusterContext: {
        name: "cluster-test",
        version: "4.19.0",
        region: "eastus",
        nodeCount: 3,
        status: "Degraded",
        recentEvents: [],
        alerts: [],
        upgradeHistory: [],
      },
    };
    vi.clearAllMocks();
    mocks.getAiReadiness.mockReturnValue({ ready: true, mockMode: false });
    mocks.shouldDegradeOnQuotaExhausted.mockReturnValue(true);
    mocks.chargeAiBudget.mockResolvedValue("ok");
    mocks.reserveAiTurn.mockResolvedValue("reserved");
    mocks.releaseAiTurn.mockResolvedValue(undefined);
    mocks.touch.mockResolvedValue(undefined);
    mocks.buildScenarioContext.mockReturnValue("scenario context");
    mocks.reserveOptionalAiRequest.mockResolvedValue(true);
    mocks.buildSimNow.mockReturnValue("sim now");
    mocks.buildCommandSystemPrompt.mockReturnValue("system prompt");
    mocks.resolveAngleBracketPlaceholders.mockImplementation((value: unknown) => value);
    mocks.generateMockCommandOutput.mockReturnValue("fallback output");
    mocks.getSessionStore.mockReturnValue({
      get: mocks.sessionGet,
      reserveAiTurn: mocks.reserveAiTurn,
      releaseAiTurn: mocks.releaseAiTurn,
      touch: mocks.touch,
    });
    mocks.sessionGet.mockResolvedValue({
      token: "session-123",
      platform: "openshift",
      difficulty: "easy",
      scenarioId: "scenario_test_easy",
      scenarioTitle: "Test Scenario",
      scenarioPayload: JSON.stringify(sessionScenario),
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
    vi.restoreAllMocks();
  });

  it("reports a missing answer and asks the player to run the command again", async () => {
    const degradedError = new Error("model did not include text content");
    mocks.generateAiText.mockRejectedValue(degradedError);

    const app = express();
    app.use(express.json());
    app.use("/api/command", commandRouter);
    const server = await new Promise<Server>((resolve) => {
      const listeningServer = app.listen(0, "127.0.0.1", () => resolve(listeningServer));
    });

    try {
      const { port } = server.address() as AddressInfo;
      const response = await fetch(`http://127.0.0.1:${port}/api/command`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          sessionToken: "session-123",
          command: "oc get pods",
          type: "oc",
          scenario: null,
          commandHistory: [],
        }),
      });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({
        output: "The simulator gave no answer and the command did not run. Run it again.",
        exitCode: 1,
        mode: "refused",
        degradedReason: "missing_output",
      });
      expect(mocks.captureBackendRouteError).toHaveBeenCalledTimes(1);
      expect(mocks.captureBackendRouteError.mock.calls[0]?.[1]).toBe(degradedError);
    } finally {
      await close(server);
    }
  });

  it("reuses the rate-limit session lookup on hot command requests", async () => {
    const sessionToken = "11111111-1111-4111-8111-111111111111";
    mocks.getAiReadiness.mockReturnValue({ ready: true, mockMode: true });
    mocks.generateMockCommandOutput.mockReturnValue("mock output");

    const app = express();
    app.use(express.json());
    app.use("/api/command", aiRateLimit, commandRouter);
    const server = await new Promise<Server>((resolve) => {
      const listeningServer = app.listen(0, "127.0.0.1", () => resolve(listeningServer));
    });

    try {
      const { port } = server.address() as AddressInfo;
      const response = await fetch(`http://127.0.0.1:${port}/api/command`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          sessionToken,
          command: "oc get pods",
          type: "oc",
          scenario: null,
          commandHistory: [],
        }),
      });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({
        output: "mock output",
        exitCode: 0,
        mode: "mock",
      });
      // The mock follows the session platform and the stored scenario's
      // cluster version, so its kubelets match that scenario.
      expect(mocks.generateMockCommandOutput).toHaveBeenCalledWith(
        "oc get pods",
        "oc",
        { platform: "openshift", clusterVersion: "4.19.0", region: "eastus" },
      );
      expect(mocks.sessionGet).toHaveBeenCalledTimes(1);
      expect(mocks.sessionGet).toHaveBeenCalledWith(sessionToken);
    } finally {
      await close(server);
    }
  });

  it("rejects invalid stored session scenario payloads", async () => {
    mocks.sessionGet.mockResolvedValueOnce({
      token: "session-123",
      platform: "openshift",
      difficulty: "easy",
      scenarioId: "scenario_test_easy",
      scenarioTitle: "Test Scenario",
      scenarioPayload: "{",
      startTime: Date.now(),
      used: false,
      trafficSource: "player",
      identityKind: "anonymous",
      githubUserId: null,
      githubLogin: null,
      anonymousClaimKey: null,
      persistentScoreEligible: false,
    });

    const app = express();
    app.use(express.json());
    app.use("/api/command", commandRouter);
    const server = await new Promise<Server>((resolve) => {
      const listeningServer = app.listen(0, "127.0.0.1", () => resolve(listeningServer));
    });

    try {
      const { port } = server.address() as AddressInfo;
      const response = await fetch(`http://127.0.0.1:${port}/api/command`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          sessionToken: "session-123",
          command: "oc get pods",
          type: "oc",
          scenario: null,
          commandHistory: [],
        }),
      });

      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toEqual({
        error: "Session scenario context is unavailable",
      });
    } finally {
      await close(server);
    }
  });

  async function postCommand(
    options: { budgetExhausted?: boolean; budgetStoreUnavailable?: boolean; body?: Record<string, unknown> } = {},
  ): Promise<Response> {
    const app = express();
    app.use(express.json());
    if (options.budgetStoreUnavailable) {
      mocks.chargeAiBudget.mockImplementation(async (res: express.Response) => {
        res.setHeader("x-sresim-ai-budget", "store-unavailable");
        return "unavailable";
      });
    }
    if (options.budgetExhausted) {
      mocks.chargeAiBudget.mockImplementation(async (res: express.Response) => {
        res.setHeader("x-sresim-ai-budget", "daily-exhausted");
        return "daily";
      });
    }
    app.use("/api/command", commandRouter);
    const server = await new Promise<Server>((resolve) => {
      const listeningServer = app.listen(0, "127.0.0.1", () => resolve(listeningServer));
    });

    try {
      const { port } = server.address() as AddressInfo;
      return await fetch(`http://127.0.0.1:${port}/api/command`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          sessionToken: "session-123",
          command: "oc get pods",
          type: "oc",
          scenario: null,
          commandHistory: [],
          ...options.body,
        }),
      });
    } finally {
      await close(server);
    }
  }

  it("ends the game as a refused command when the provider's budget is spent", async () => {
    mocks.generateAiText.mockRejectedValue(
      new AiQuotaExhaustedError("daily", "The shared budget is spent."),
    );

    const response = await postCommand();

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      output:
        "The shared AI budget for today is spent, so this investigation ends here with your score so far. The budget resets at midnight UTC.",
      exitCode: 1,
      mode: "refused",
      degradedReason: "quota_exhausted",
      sessionLimitReached: true,
    });
  });

  it("keeps the 429 for an ordinary throttle, which retrying can clear", async () => {
    mocks.generateAiText.mockRejectedValue(
      new AiThrottledError("Rate-limited. Please wait a moment and try again."),
    );

    const response = await postCommand();

    expect(response.status).toBe(429);
    await expect(response.json()).resolves.toEqual({
      error: "Rate-limited. Please wait a moment and try again.",
    });
  });

  it("restores the 429 for an exhausted budget when degradation is switched off", async () => {
    mocks.shouldDegradeOnQuotaExhausted.mockReturnValue(false);
    mocks.generateAiText.mockRejectedValue(
      new AiQuotaExhaustedError("credits", "The shared account is out of credit."),
    );

    const response = await postCommand();

    expect(response.status).toBe(429);
    await expect(response.json()).resolves.toMatchObject({
      error: "The shared AI budget is spent. Please come back later.",
      code: "ai_budget_exhausted",
      scope: "credits",
    });
  });

  it("ends the game with a non-AI closing answer once the session's turn cap is reached", async () => {
    mocks.reserveAiTurn.mockResolvedValue("capped");

    const response = await postCommand();

    expect(response.status).toBe(200);
    expect(response.headers.get("x-sresim-session-limit")).toBe("reached");
    const body = (await response.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      exitCode: 1,
      mode: "session_limit",
      sessionLimitReached: true,
      aiTurnCap: 40,
    });
    expect(body.output).toContain("Session limit reached");
    expect(mocks.reserveAiTurn).toHaveBeenCalledWith("session-123", 40);
    expect(mocks.chargeAiBudget).not.toHaveBeenCalled();
    expect(mocks.generateAiText).not.toHaveBeenCalled();
    expect(mocks.releaseAiTurn).not.toHaveBeenCalled();
  });

  it("refuses a session consumed or expired since it was read, without a provider call", async () => {
    mocks.reserveAiTurn.mockResolvedValue("not-live");

    const response = await postCommand();

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({
      error: SESSION_EXPIRED_MESSAGE,
    });
    expect(mocks.chargeAiBudget).not.toHaveBeenCalled();
    expect(mocks.generateAiText).not.toHaveBeenCalled();
  });

  // The turn is settled in the route's `finally`, after the response is on
  // the wire, so a release is awaited rather than asserted synchronously.
  async function expectTurnReleased(): Promise<void> {
    await vi.waitFor(() => expect(mocks.releaseAiTurn).toHaveBeenCalledWith("session-123"));
    expect(mocks.releaseAiTurn).toHaveBeenCalledTimes(1);
  }

  it("hands the turn back when the shared budget is spent", async () => {
    await postCommand({ budgetExhausted: true });

    expect(mocks.reserveAiTurn).toHaveBeenCalledTimes(1);
    await expectTurnReleased();
  });

  it("hands the turn back when the provider throttles", async () => {
    mocks.generateAiText.mockRejectedValue(new AiThrottledError("slow down"));

    const response = await postCommand();

    expect(response.status).toBe(429);
    await expectTurnReleased();
  });

  it.each([
    [{}, false],
    [{ stateMutated: true }, true],
    [{ outsideChanges: ["the share is 200 GiB"] }, true],
  ])("puts the scenario's facts right before the command and the note on it right after (%j)", async (body, changed) => {
    mocks.generateAiText.mockResolvedValueOnce("web   10.0.0.1:8080   3d");
    const commandHistory = [{ command: "oc get pods", output: "web", type: "oc" }];
    await postCommand({ body: { command: "oc get ep web", commandHistory, ...body } });
    expect(mocks.generateAiText.mock.calls[0]![0].messages[0].content).toMatch(
      new RegExp(`^\\[facts, 1 commands, changed: ${changed}\\]Print .+:\\n\\noc get ep web\\n\\n\\[note on oc get ep web for \\w+\\]`),
    );
  });

  describe("a Forbidden error for the player, who is administrator", () => {
    const denied =
      'Error from server (Forbidden): pods is forbidden: User "developer" cannot get resource "pods/log" in API group "" in the namespace "web"';
    const workloadDenied =
      'Error from server (Forbidden): secrets is forbidden: User "system:serviceaccount:web:app" cannot list resource "secrets" in API group "" in the namespace "web"';
    const outputOf = async (command: string, ...answers: string[]) => {
      for (const answer of answers) mocks.generateAiText.mockResolvedValueOnce(answer);
      const response = await postCommand({ body: { command } });
      return ((await response.json()) as { output: string }).output;
    };

    it("is asked again once, and the player sees the second answer", async () => {
      const command = "oc logs web-1 -n web";
      expect(await outputOf(command, `\`\`\`\n$ ${command}\n${denied}\n\`\`\``, `$ ${command}\nGET / 200`)).toBe("GET / 200");
      expect(mocks.generateAiText).toHaveBeenCalledTimes(2);
      const [first, second] = mocks.generateAiText.mock.calls.map(([request]) => request);
      expect(second.messages[0].content).toContain("logged in as administrator");
      expect(second.signal).toBe(first.signal);
      expect(first.budgetViewerKey).toBeTruthy();
      expect(mocks.reserveOptionalAiRequest).toHaveBeenCalledWith({ viewerKey: first.budgetViewerKey });
    });

    it("is asked again for a role binding, whose --user is not the player", async () => {
      expect(await outputOf("oc create rolebinding edit-dev --clusterrole=edit --user=dev -n web", denied, "created")).toBe("created");
    });

    it("leaves a first request that takes too long to the usual message", async () => {
      vi.stubEnv("AI_COMMAND_TIMEOUT_MS", "50");
      mocks.generateAiText.mockReturnValueOnce(new Promise(() => {}));
      const response = await postCommand();
      vi.unstubAllEnvs();
      expect(await response.json()).toMatchObject({ mode: "refused", degradedReason: "timeout" });
    });

    it("stands when there is no AI budget left for a second request", async () => {
      mocks.reserveOptionalAiRequest.mockResolvedValue(false);
      expect(await outputOf("oc logs web-1 -n web", denied)).toBe(denied);
      expect(mocks.generateAiText).toHaveBeenCalledTimes(1);
    });

    it.each([denied, "", "```\n```", "$ oc logs web-1 -n web", "I can't simulate that output."])("stands when the second answer is %j", async (second) => {
      expect(await outputOf("oc logs web-1 -n web", denied, second)).toBe(denied);
      expect(mocks.generateAiText).toHaveBeenCalledTimes(2);
    });

    it.each([
      ["takes too long", () => new Promise(() => {})],
      ["fails", () => Promise.reject(new Error("provider down"))],
    ])("stands when the second request %s", async (_label, second) => {
      vi.stubEnv("AI_COMMAND_TIMEOUT_MS", "50");
      mocks.generateAiText.mockResolvedValueOnce(denied).mockImplementationOnce(second);
      const output = await outputOf("oc logs web-1 -n web");
      vi.unstubAllEnvs();
      expect(output).toBe(denied);
    });

    it.each([
      ["a command run inside a pod", "oc exec web-1 -n web -- oc get secrets", workloadDenied],
      ["an application's own log", "oc logs deploy/web -n web", workloadDenied.replace("Error from server (Forbidden)", "Error")],
      ["another kubeconfig", "KUBECONFIG=/tmp/dev oc get pods", denied],
      ["another identity", "oc get pods --as=system:serviceaccount:web:default", denied],
      ["an exceeded quota", "oc create -f pod.yaml", 'Error from server (Forbidden): error when creating "pod.yaml": pods "web" is forbidden: exceeded quota: compute'],
      ["a controller's own log", "oc logs controller-1", `E0101 reflector.go:150] Failed to watch: ${denied}`],
    ])("is the real answer for %s", async (_label, command, answer) => {
      expect(await outputOf(command, answer)).toBe(answer);
      expect(mocks.generateAiText).toHaveBeenCalledTimes(1);
    });
  });

  it("hands the turn back when a provider quota error ends the game", async () => {
    mocks.generateAiText.mockRejectedValue(new AiQuotaExhaustedError("daily", "spent"));

    const response = await postCommand();

    expect(((await response.json()) as { mode: string }).mode).toBe("refused");
    await expectTurnReleased();
  });

  it("hands the turn back when the model returns no output", async () => {
    mocks.generateAiText.mockRejectedValue(new Error("Response finished without output text"));

    const response = await postCommand();

    expect(((await response.json()) as { degradedReason: string }).degradedReason).toBe(
      "missing_output",
    );
    await expectTurnReleased();
  });

  it.each([
    ["an empty string", ""],
    ["whitespace only", "  \n\t "],
    ["an empty code fence", "```\n```"],
    ["a refusal", "I'm not going to simulate that output. The command is a live fix."],
    ["a refusal after a comment", "This is an Azure command.\n\nI can’t reproduce its output here."],
  ])(
    "treats a provider answer of %s as missing output and hands the turn back",
    async (_label, responseText) => {
      // Some adapters (Vertex) return the trimmed text rather than throwing
      // when the model produced nothing, so the route has to catch it.
      mocks.generateAiText.mockResolvedValue(responseText);

      const response = await postCommand();

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({
        output: "The simulator gave no answer and the command did not run. Run it again.",
        exitCode: 1,
        mode: "refused",
        degradedReason: "missing_output",
      });
      await expectTurnReleased();
    },
  );

  it.each([
    ["(no output)", "(no output)"],
    ["The redirect sends the YAML to a file.\n\n(no output)", "(no output)"],
    ["log: worker can't continue: I/O error", "log: worker can't continue: I/O error"],
  ])("answers %j with %j", async (responseText, output) => {
    mocks.generateAiText.mockResolvedValue(responseText);

    await expect((await postCommand()).json()).resolves.toEqual({ output, exitCode: 0 });
  });

  it("tells the model what others changed outside the terminal", async () => {
    mocks.generateAiText.mockResolvedValue("ok");

    await postCommand({ body: { outsideChanges: ["the share is 200 GiB", 7] } });

    expect(mocks.buildCommandSystemPrompt).toHaveBeenLastCalledWith(
      "oc",
      expect.anything(),
      expect.anything(),
      [],
      expect.anything(),
      ["the share is 200 GiB"],
    );
  });

  it("keeps the turn when the provider answered, and charges its retries to the same viewer", async () => {
    mocks.generateAiText.mockResolvedValue("NAME STATUS");

    const response = await postCommand();

    expect(response.status).toBe(200);
    const [, options] = mocks.chargeAiBudget.mock.calls[0] as [unknown, { viewerKey: string }];
    expect(mocks.generateAiText).toHaveBeenCalledWith(
      expect.objectContaining({ budgetViewerKey: options.viewerKey }),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(mocks.releaseAiTurn).not.toHaveBeenCalled();
  });

  it("moves a timestamp the model put after now back to now", async () => {
    const minutesAhead = new Date(Date.now() + 5 * 60_000).toISOString();
    mocks.generateAiText.mockResolvedValue(`Last Updated: ${minutesAhead}`);
    const before = Date.now();

    const response = await postCommand();

    const { output } = (await response.json()) as { output: string };
    const stamp = Date.parse(output.replace("Last Updated: ", ""));
    expect(stamp).toBeGreaterThanOrEqual(Math.floor(before / 1000) * 1000);
    expect(stamp).toBeLessThanOrEqual(Date.now());
  });

  it("puts right the year of a describe date of today", async () => {
    const today = new Date(Date.now() - 60_000).toUTCString().replace("GMT", "+0000");
    const year = new Date(Date.now() - 60_000).getUTCFullYear();
    mocks.generateAiText.mockResolvedValue(`Start Time: ${today.replace(String(year), String(year - 1))}`);

    const response = await postCommand();

    await expect(response.json()).resolves.toMatchObject({ output: `Start Time: ${today}` });
  });

  it("answers a spent shared budget without asking the provider first", async () => {
    const response = await postCommand({ budgetExhausted: true });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      output:
        "The shared AI budget for today is spent, so this investigation ends here with your score so far. The budget resets at midnight UTC.",
      exitCode: 1,
      mode: "refused",
      degradedReason: "quota_exhausted",
      sessionLimitReached: true,
    });
    // The point of checking the budget in the route: the request that the
    // shared account cannot afford never leaves the process.
    expect(mocks.generateAiText).not.toHaveBeenCalled();
    expect(mocks.generateMockCommandOutput).not.toHaveBeenCalled();
    expect(response.headers.get("x-sresim-session-limit")).toBe("reached");
  });

  it("leaves the header on the cause when a spent budget is answered with 429", async () => {
    mocks.shouldDegradeOnQuotaExhausted.mockReturnValue(false);

    const response = await postCommand({ budgetExhausted: true });

    expect(response.status).toBe(429);
    expect(response.headers.get("x-sresim-ai-budget")).toBe("daily-exhausted");
    await response.json();
  });

  it("keeps the 429 for a spent shared budget when degradation is switched off", async () => {
    mocks.shouldDegradeOnQuotaExhausted.mockReturnValue(false);

    const response = await postCommand({ budgetExhausted: true });

    await expectDailyBudgetRefusal(response);
    expect(mocks.generateAiText).not.toHaveBeenCalled();
  });

  it.each([true, false])("answers an unreadable budget store with 503 and keeps the game (degrade=%s)", async (degrade) => {
    mocks.shouldDegradeOnQuotaExhausted.mockReturnValue(degrade);

    const response = await postCommand({ budgetStoreUnavailable: true });

    // Not the refusal of the case above: nothing was observed and nothing spent, so the client is asked back in a
    // minute rather than at midnight UTC.
    await expectBudgetUnavailableRefusal(response);
    expect(mocks.generateAiText).not.toHaveBeenCalled();
  });

});
