import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import { mkdtemp, rm } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import {
  MAX_SCORING_EVENTS,
  MAX_SCORING_REASON_BYTES,
  scoreToGrade,
  type ScoringEvent,
} from "../../../shared/types/scoring";
import {
  MAX_TELEMETRY_COMMAND_BYTES,
  MAX_TELEMETRY_COMMANDS,
} from "../../../shared/types/gameplay";
import {
  SIXTY_EVENT_GAME_SCORE,
  buildSixtyEventGame,
} from "../../../shared/testing/scoring-fixtures";

async function httpRequest(
  app: express.Express,
  method: "GET" | "POST",
  path: string,
  body?: unknown,
  extraHeaders: Record<string, string> = {},
): Promise<{
  status: number;
  body: Record<string, unknown>;
  headers: Record<string, string | string[] | undefined>;
}> {
  const { request } = await import("http");
  return new Promise((resolve, reject) => {
    const server = app.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        server.close();
        reject(new Error("Bad address"));
        return;
      }

      const payload = body ? JSON.stringify(body) : undefined;
      const headers: Record<string, string> = {};
      if (payload) {
        headers["Content-Type"] = "application/json";
        headers["Content-Length"] = String(Buffer.byteLength(payload));
      }
      Object.assign(headers, extraHeaders);

      const req = request(
        {
          hostname: "127.0.0.1",
          port: addr.port,
          path,
          method,
          headers,
        },
        (res) => {
          let data = "";
          res.on("data", (chunk) => (data += chunk));
          res.on("end", () => {
            server.close();
            resolve({
              status: res.statusCode ?? 500,
              body: JSON.parse(data),
              headers: res.headers,
            });
          });
        },
      );

      req.on("error", (error) => {
        server.close();
        reject(error);
      });

      if (payload) req.write(payload);
      req.end();
    });
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

describe("gameplay routes", () => {
  let tmpDir: string;
  let origDataDir: string | undefined;
  let origMockMode: string | undefined;
  let origGameplayRateLimitMax: string | undefined;
  let origGameplayAdminRateLimitMax: string | undefined;
  let origGameplayAdminToken: string | undefined;

  let gameplayRouter: typeof import("./gameplay").gameplayRouter;
  let scoresRouter: typeof import("./scores").scoresRouter;
  let httpHardening: typeof import("../lib/http-hardening");
  let getSessionStore: typeof import("../lib/storage").getSessionStore;
  let getMetricsStore: typeof import("../lib/storage").getMetricsStore;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "gameplay-routes-test-"));
    origDataDir = process.env.DATA_DIR;
    origMockMode = process.env.AI_MOCK_MODE;
    origGameplayRateLimitMax = process.env.GAMEPLAY_TELEMETRY_RATE_LIMIT_MAX;
    origGameplayAdminRateLimitMax = process.env.GAMEPLAY_ADMIN_RATE_LIMIT_MAX;
    origGameplayAdminToken = process.env.GAMEPLAY_ADMIN_TOKEN;
    process.env.DATA_DIR = tmpDir;
    process.env.AI_MOCK_MODE = "true";
    delete process.env.GAMEPLAY_TELEMETRY_RATE_LIMIT_MAX;
    delete process.env.GAMEPLAY_ADMIN_RATE_LIMIT_MAX;
    delete process.env.GAMEPLAY_ADMIN_TOKEN;
    delete process.env.STORAGE_BACKEND;

    vi.resetModules();

    const storageModule = await import("../lib/storage");
    await storageModule.initStorage();
    getSessionStore = storageModule.getSessionStore;
    getMetricsStore = storageModule.getMetricsStore;

    const gameplayModule = await import("./gameplay");
    gameplayRouter = gameplayModule.gameplayRouter;
    scoresRouter = (await import("./scores")).scoresRouter;
    httpHardening = await import("../lib/http-hardening");
  }, 120000);

  afterEach(async () => {
    if (origDataDir === undefined) {
      delete process.env.DATA_DIR;
    } else {
      process.env.DATA_DIR = origDataDir;
    }

    if (origMockMode === undefined) {
      delete process.env.AI_MOCK_MODE;
    } else {
      process.env.AI_MOCK_MODE = origMockMode;
    }

    if (origGameplayRateLimitMax === undefined) {
      delete process.env.GAMEPLAY_TELEMETRY_RATE_LIMIT_MAX;
    } else {
      process.env.GAMEPLAY_TELEMETRY_RATE_LIMIT_MAX = origGameplayRateLimitMax;
    }

    if (origGameplayAdminRateLimitMax === undefined) {
      delete process.env.GAMEPLAY_ADMIN_RATE_LIMIT_MAX;
    } else {
      process.env.GAMEPLAY_ADMIN_RATE_LIMIT_MAX = origGameplayAdminRateLimitMax;
    }

    if (origGameplayAdminToken === undefined) {
      delete process.env.GAMEPLAY_ADMIN_TOKEN;
    } else {
      process.env.GAMEPLAY_ADMIN_TOKEN = origGameplayAdminToken;
    }

    await rm(tmpDir, { recursive: true, force: true });
  });

  function createApp() {
    const app = express();
    app.use(express.json());
    app.use("/api/gameplay", gameplayRouter);
    return app;
  }

  // The production body parsers and both scoring routes, as app.ts mounts them.
  function createScoringApp() {
    const app = express();
    app.use("/api/gameplay", httpHardening.jsonRouteParsers.gameplay, gameplayRouter);
    app.use("/api/scores", httpHardening.jsonRouteParsers.scores, scoresRouter);
    app.use(httpHardening.jsonBodyParserErrorHandler);
    return app;
  }

  function scoringEvent(overrides: Partial<ScoringEvent> = {}): ScoringEvent {
    return {
      type: "bonus",
      dimension: "safety",
      points: 3,
      reason: "Checked dashboards first",
      timestamp: 1_765_650_000_000,
      ...overrides,
    };
  }

  it("POST /api/gameplay records sanitized lifecycle telemetry", async () => {
    const token = await getSessionStore().create("hard", "Etcd Quorum Loss");
    const app = createApp();
    const metadata = Object.fromEntries(
      Array.from({ length: 25 }, (_, index) => [`key-${index}`, `value-${index}`]),
    );

    const response = await httpRequest(app, "POST", "/api/gameplay", {
      sessionToken: token,
      lifecycleState: "completed",
      nickname: `  ${"player-one-with-a-very-long-name".slice(0, 35)}  `,
      commandCount: "6",
      commandsExecuted: Array.from({ length: 50 }, (_, index) => `  command-${index}  `),
      chatMessageCount: "8",
      durationMs: "120000",
      scoreTotal: "88",
      grade: "B+",
      scoringEvents: buildSixtyEventGame(),
      metadata,
    });

    expect(response.status).toBe(202);

    const history = await getMetricsStore().getPlayerHistory("player-one-with-a-ve");
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({
      sessionToken: token,
      lifecycleState: "completed",
      difficulty: "hard",
      scenarioTitle: "Etcd Quorum Loss",
      nickname: "player-one-with-a-ve",
      commandCount: 6,
      commandsExecuted: Array.from({ length: 50 }, (_, index) => `command-${index}`),
      chatMessageCount: 8,
      durationMs: 120000,
      // Derived from the events; the client's scoreTotal and grade are ignored.
      scoreTotal: SIXTY_EVENT_GAME_SCORE.total,
      grade: scoreToGrade(SIXTY_EVENT_GAME_SCORE.total),
      completed: true,
    });
    expect(history[0].scoringEvents).toEqual(buildSixtyEventGame());
    expect(history[0].metadata).toEqual(
      Object.fromEntries(
        Array.from({ length: 20 }, (_, index) => [`key-${index}`, `value-${index}`]),
      ),
    );
  });

  it("POST /api/gameplay logs [gameplay] lines with counts, also after a reload, and no name, token or title", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const token = await getSessionStore().create("easy", "Hidden Title");
    const app = createApp();
    const abandoned = { sessionToken: token, lifecycleState: "abandoned", nickname: "player-one", commandCount: 0 };
    await httpRequest(app, "POST", "/api/gameplay", {
      ...abandoned,
      chatMessageCount: 0,
      durationMs: 60_000,
      metadata: { failedReplies: 0, leftUnanswered: false },
    });
    await httpRequest(app, "POST", "/api/gameplay", {
      ...abandoned,
      chatMessageCount: 1,
      durationMs: 2_100_000,
      metadata: { failedReplies: 2, leftUnanswered: true, lastReplyFailure: "timeout" },
    });

    const lines = log.mock.calls.map(([line]) => String(line)).filter((line) => line.startsWith("[gameplay]"));
    log.mockRestore();
    const game = { lifecycleState: "abandoned", platform: "openshift", difficulty: "easy", trafficSource: "player" };
    expect(lines.map((line) => JSON.parse(line.slice("[gameplay] ".length)))).toEqual([
      { ...game, chatMessages: 0, commands: 0, failedReplies: 0, leftUnanswered: false, minutes: 1 },
      { ...game, chatMessages: 1, commands: 0, failedReplies: 2, leftUnanswered: true, minutes: 35, repeat: true },
    ]);
  });

  it("POST /api/gameplay rejects invalid lifecycle states", async () => {
    const token = await getSessionStore().create("easy", "The Sleeping Cluster");
    const app = createApp();

    const response = await httpRequest(app, "POST", "/api/gameplay", {
      sessionToken: token,
      lifecycleState: "paused",
    });

    expect(response.status).toBe(400);
    expect(response.body.error).toContain("Invalid lifecycle state");
  });

  it("POST /api/gameplay rejects GitHub sessions without a login identity", async () => {
    const token = await getSessionStore().create({
      platform: "openshift",
      difficulty: "easy",
      scenarioTitle: "Incomplete GitHub Identity",
      identityKind: "github",
      githubUserId: "missing-login",
      githubLogin: null,
      anonymousClaimKey: null,
      persistentScoreEligible: true,
    });
    const app = createApp();

    const response = await httpRequest(app, "POST", "/api/gameplay", {
      sessionToken: token,
      lifecycleState: "started",
    });

    expect(response.status).toBe(409);
    expect(response.body.error).toContain("identity is incomplete");
  });

  it("POST /api/gameplay records the session traffic source", async () => {
    const token = await getSessionStore().create({
      platform: "openshift",
      difficulty: "easy",
      scenarioTitle: "The Sleeping Cluster",
      trafficSource: "automated",
      identityKind: "github",
      githubUserId: "traffic-gh",
      githubLogin: "traffic-gh",
      anonymousClaimKey: null,
      persistentScoreEligible: true,
    });
    const app = createApp();

    const response = await httpRequest(app, "POST", "/api/gameplay", {
      sessionToken: token,
      lifecycleState: "completed",
      nickname: "traffic-player",
    });

    expect(response.status).toBe(202);

    const history = await getMetricsStore().getPlayerHistory("traffic-gh");
    expect(history).toHaveLength(1);
    expect(history[0]?.trafficSource).toBe("automated");
  });

  it("POST /api/gameplay records platform from the active session", async () => {
    const token = await getSessionStore().create({
      platform: "aro-hcp",
      difficulty: "medium",
      scenarioTitle: "NodePool Config Drift",
      identityKind: "github",
      githubUserId: "platform-gh",
      githubLogin: "platform-gh",
      anonymousClaimKey: null,
      persistentScoreEligible: true,
    });
    const app = createApp();

    const response = await httpRequest(app, "POST", "/api/gameplay", {
      sessionToken: token,
      platform: "aro-hcp",
      lifecycleState: "completed",
      nickname: "platform-player",
    });

    expect(response.status).toBe(202);

    const history = await getMetricsStore().getPlayerHistory("platform-gh");
    expect(history).toHaveLength(1);
    expect(history[0]?.platform).toBe("aro-hcp");
  });

  it("GET /api/gameplay/admin rejects requests without the admin bearer token", async () => {
    process.env.GAMEPLAY_ADMIN_TOKEN = "gameplay-admin-secret";
    const app = createApp();

    const response = await httpRequest(app, "GET", "/api/gameplay/admin");

    expect(response.status).toBe(401);
    expect(response.body.error).toContain("Unauthorized");
  });

  it("GET /api/gameplay/admin accepts a trimmed bearer token when the configured token has surrounding whitespace", async () => {
    process.env.GAMEPLAY_ADMIN_TOKEN = "  gameplay-admin-secret  ";
    const app = createApp();

    const response = await httpRequest(app, "GET", "/api/gameplay/admin", undefined, {
      authorization: "Bearer gameplay-admin-secret",
    });

    expect(response.status).toBe(200);
    expect(response.body.summary).toMatchObject({
      totalSessions: 0,
      completedSessions: 0,
      abandonedSessions: 0,
      inProgressSessions: 0,
    });
    expect(String(response.headers["cache-control"] ?? "")).toContain("no-store");
    const varyHeader = Array.isArray(response.headers.vary)
      ? response.headers.vary.join(",")
      : String(response.headers.vary ?? "");
    expect(varyHeader.toLowerCase()).toContain("authorization");
    expect(varyHeader.toLowerCase()).toContain("x-gameplay-admin-token");
  });

  it("GET /api/gameplay/admin filters analytics by platform when requested", async () => {
    process.env.GAMEPLAY_ADMIN_TOKEN = "gameplay-admin-secret";
    const classicToken = await getSessionStore().create({
      platform: "openshift",
      difficulty: "easy",
      scenarioTitle: "Classic Session",
      identityKind: "github",
      githubUserId: "classic-gh",
      githubLogin: "classic-gh",
      anonymousClaimKey: null,
      persistentScoreEligible: true,
    });
    const aksToken = await getSessionStore().create({
      platform: "aks",
      difficulty: "easy",
      scenarioTitle: "AKS Session",
      identityKind: "github",
      githubUserId: "aks-gh",
      githubLogin: "aks-gh",
      anonymousClaimKey: null,
      persistentScoreEligible: true,
    });
    const app = createApp();

    expect((await httpRequest(app, "POST", "/api/gameplay", {
      sessionToken: classicToken,
      lifecycleState: "completed",
      nickname: "classic-gh",
    })).status).toBe(202);
    expect((await httpRequest(app, "POST", "/api/gameplay", {
      sessionToken: aksToken,
      lifecycleState: "completed",
      nickname: "aks-admin",
    })).status).toBe(202);

    const response = await httpRequest(
      app,
      "GET",
      "/api/gameplay/admin?platform=openshift",
      undefined,
      {
        authorization: "Bearer gameplay-admin-secret",
      },
    );

    expect(response.status).toBe(200);
    expect(response.body.recentSessions).toEqual([
      expect.objectContaining({
        platform: "openshift",
        nickname: "classic-gh",
      }),
    ]);
  });

  it("GET /api/gameplay/admin summarizes the latest player-only session state without exposing session tokens", async () => {
    process.env.GAMEPLAY_ADMIN_TOKEN = "gameplay-admin-secret";
    const playerToken = await getSessionStore().create({
      platform: "openshift",
      difficulty: "hard",
      scenarioTitle: "Etcd Quorum Loss",
      trafficSource: "player",
      identityKind: "github",
      githubUserId: "analytics-player",
      githubLogin: "analytics-player",
      anonymousClaimKey: null,
      persistentScoreEligible: true,
    });
    const automatedToken = await getSessionStore().create({
      platform: "openshift",
      difficulty: "easy",
      scenarioTitle: "Synthetic Smoke",
      trafficSource: "automated",
      identityKind: "github",
      githubUserId: "analytics-bot",
      githubLogin: "analytics-bot",
      anonymousClaimKey: null,
      persistentScoreEligible: true,
    });
    const app = createApp();

    expect((await httpRequest(app, "POST", "/api/gameplay", {
      sessionToken: playerToken,
      lifecycleState: "started",
      metadata: { source: "scenario" },
    })).status).toBe(202);

    expect((await httpRequest(app, "POST", "/api/gameplay", {
      sessionToken: playerToken,
      lifecycleState: "completed",
      nickname: "analytics-player",
      commandCount: 6,
      chatMessageCount: 8,
      durationMs: 120000,
      scoringEvents: [
        scoringEvent({ dimension: "efficiency", points: 25 }),
        scoringEvent({ dimension: "safety", points: 25 }),
        scoringEvent({ dimension: "documentation", points: 20 }),
        scoringEvent({ dimension: "accuracy", points: 12 }),
      ],
    })).status).toBe(202);

    expect((await httpRequest(app, "POST", "/api/gameplay", {
      sessionToken: automatedToken,
      lifecycleState: "completed",
      nickname: "automation",
      commandCount: 1,
      chatMessageCount: 1,
      durationMs: 1000,
      scoreTotal: 100,
      grade: "A",
    })).status).toBe(202);

    const admin = await httpRequest(app, "GET", "/api/gameplay/admin", undefined, {
      authorization: "Bearer gameplay-admin-secret",
    });

    expect(admin.status).toBe(200);
    expect(admin.body.summary).toMatchObject({
      totalSessions: 1,
      completedSessions: 1,
      abandonedSessions: 0,
      inProgressSessions: 0,
    });
    expect(admin.body.byDifficulty).toEqual([
      expect.objectContaining({
        difficulty: "hard",
        totalSessions: 1,
        completedSessions: 1,
      }),
    ]);
    expect(admin.body.recentSessions).toEqual([
      expect.objectContaining({
        lifecycleState: "completed",
        difficulty: "hard",
        scenarioTitle: "Etcd Quorum Loss",
        nickname: "analytics-player",
        commandCount: 6,
        scoreTotal: 82,
        grade: "B",
      }),
    ]);
    const recentSessions = admin.body.recentSessions;
    expect(Array.isArray(recentSessions)).toBe(true);
    if (!Array.isArray(recentSessions)) {
      throw new Error("Expected recentSessions to be an array");
    }

    const recentSession = recentSessions[0];
    expect(isRecord(recentSession)).toBe(true);
    if (!isRecord(recentSession)) {
      throw new Error("Expected the first recent session entry to be an object");
    }

    expect(Object.prototype.hasOwnProperty.call(recentSession, "sessionToken")).toBe(false);
  });

  it("GET /api/gameplay/admin is not rate limited by gameplay POST traffic", async () => {
    process.env.GAMEPLAY_ADMIN_TOKEN = "gameplay-admin-secret";
    process.env.GAMEPLAY_TELEMETRY_RATE_LIMIT_MAX = "1";
    const token = await getSessionStore().create("easy", "The Sleeping Cluster");
    const app = createApp();

    expect((await httpRequest(app, "POST", "/api/gameplay", {
      sessionToken: token,
      lifecycleState: "started",
    })).status).toBe(202);

    const admin = await httpRequest(app, "GET", "/api/gameplay/admin", undefined, {
      authorization: "Bearer gameplay-admin-secret",
    });

    expect(admin.status).toBe(200);
    expect(admin.body.summary).toMatchObject({
      totalSessions: 1,
      completedSessions: 0,
      abandonedSessions: 0,
      inProgressSessions: 1,
    });
  });

  it("GET /api/gameplay/admin applies a dedicated admin rate limit bucket", async () => {
    process.env.GAMEPLAY_ADMIN_TOKEN = "gameplay-admin-secret";
    process.env.GAMEPLAY_ADMIN_RATE_LIMIT_MAX = "1";
    const app = createApp();

    const first = await httpRequest(app, "GET", "/api/gameplay/admin", undefined, {
      authorization: "Bearer gameplay-admin-secret",
    });
    const limited = await httpRequest(app, "GET", "/api/gameplay/admin", undefined, {
      authorization: "Bearer gameplay-admin-secret",
    });

    expect(first.status).toBe(200);
    expect(limited.status).toBe(429);
    expect(limited.body.error).toContain("Too many gameplay admin requests");
  });

  it("GET /api/gameplay/admin ignores rotating session tokens when keying the admin rate limit", async () => {
    process.env.GAMEPLAY_ADMIN_TOKEN = "gameplay-admin-secret";
    process.env.GAMEPLAY_ADMIN_RATE_LIMIT_MAX = "1";
    const tokenA = await getSessionStore().create("easy", "The Sleeping Cluster");
    const tokenB = await getSessionStore().create("easy", "The Sleeping Cluster");
    const app = createApp();

    const first = await httpRequest(app, "GET", "/api/gameplay/admin", {
      sessionToken: tokenA,
    }, {
      authorization: "Bearer gameplay-admin-secret",
    });
    const limited = await httpRequest(app, "GET", "/api/gameplay/admin", {
      sessionToken: tokenB,
    }, {
      authorization: "Bearer gameplay-admin-secret",
    });

    expect(first.status).toBe(200);
    expect(limited.status).toBe(429);
    expect(limited.body.error).toContain("Too many gameplay admin requests");
  });

  it("GET /api/gameplay/admin keeps cache hardening headers on 429 responses", async () => {
    process.env.GAMEPLAY_ADMIN_TOKEN = "gameplay-admin-secret";
    process.env.GAMEPLAY_ADMIN_RATE_LIMIT_MAX = "1";
    const app = createApp();

    expect((await httpRequest(app, "GET", "/api/gameplay/admin", undefined, {
      authorization: "Bearer gameplay-admin-secret",
    })).status).toBe(200);

    const limited = await httpRequest(app, "GET", "/api/gameplay/admin", undefined, {
      authorization: "Bearer gameplay-admin-secret",
    });

    expect(limited.status).toBe(429);
    expect(String(limited.headers["cache-control"] ?? "")).toContain("no-store");
    const varyHeader = Array.isArray(limited.headers.vary)
      ? limited.headers.vary.join(",")
      : String(limited.headers.vary ?? "");
    expect(varyHeader.toLowerCase()).toContain("authorization");
    expect(varyHeader.toLowerCase()).toContain("x-gameplay-admin-token");
  });

  it("GET /api/gameplay/admin keeps authenticated traffic available after unauthorized rate limit usage", async () => {
    process.env.GAMEPLAY_ADMIN_TOKEN = "gameplay-admin-secret";
    process.env.GAMEPLAY_ADMIN_RATE_LIMIT_MAX = "1";
    const app = createApp();

    const unauthorized = await httpRequest(app, "GET", "/api/gameplay/admin");
    const authorized = await httpRequest(app, "GET", "/api/gameplay/admin", undefined, {
      authorization: "Bearer gameplay-admin-secret",
    });

    expect(unauthorized.status).toBe(401);
    expect(authorized.status).toBe(200);
  });

  it("POST /api/gameplay rejects more scoring events than the bound with 400 too_many", async () => {
    const token = await getSessionStore().create("medium", "Bad Egress");
    const app = createScoringApp();

    const response = await httpRequest(app, "POST", "/api/gameplay", {
      sessionToken: token,
      lifecycleState: "completed",
      nickname: "too-many",
      scoringEvents: Array.from({ length: MAX_SCORING_EVENTS + 1 }, () => scoringEvent()),
    });

    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({
      code: "too_many",
      fields: [expect.objectContaining({ path: "scoringEvents", code: "too_many" })],
    });
    expect(await getMetricsStore().getPlayerHistory("too-many")).toHaveLength(0);
  });

  it("POST /api/gameplay stores every event of a maximal payload within the body limit", async () => {
    const token = await getSessionStore().create("hard", "Etcd Quorum Loss");
    const app = createScoringApp();
    // The widest event the bounds allow, and the most commands the route stores.
    const events = Array.from({ length: MAX_SCORING_EVENTS }, (_, index) =>
      scoringEvent({
        type: "penalty",
        dimension: "documentation",
        points: 25,
        reason: "r".repeat(MAX_SCORING_REASON_BYTES),
        timestamp: 1_765_650_000_000 + index,
      }),
    );

    const response = await httpRequest(app, "POST", "/api/gameplay", {
      sessionToken: token,
      lifecycleState: "completed",
      nickname: "max-payload",
      commandCount: 50,
      commandsExecuted: Array.from({ length: MAX_TELEMETRY_COMMANDS }, () =>
        "c".repeat(MAX_TELEMETRY_COMMAND_BYTES),
      ),
      chatMessageCount: 80,
      durationMs: 3_600_000,
      scoringEvents: events,
      metadata: {
        currentPhase: "action",
        phaseHistory: ["reading", "context", "facts", "theory", "action"],
        checkedDashboard: true,
        scenarioId: "scenario_hard_etcd_quorum_loss",
        scenarioTitle: "Etcd Quorum Loss",
      },
    });

    expect(response.status).toBe(202);
    const history = await getMetricsStore().getPlayerHistory("max-payload");
    expect(history[0].scoringEvents).toHaveLength(MAX_SCORING_EVENTS);
    expect(history[0].commandsExecuted).toHaveLength(MAX_TELEMETRY_COMMANDS);
  });

  it.each([
    ["a non-array list", "oc get nodes", "commandsExecuted", "invalid_request"],
    ["a null list", null, "commandsExecuted", "invalid_request"],
    ["more commands than the bound", Array.from({ length: MAX_TELEMETRY_COMMANDS + 1 }, () => "oc get nodes"), "commandsExecuted", "too_many"],
    ["a non-string command", ["oc get nodes", 12], "commandsExecuted[1]", "invalid_request"],
    ["a command past the byte bound", ["c".repeat(MAX_TELEMETRY_COMMAND_BYTES + 1)], "commandsExecuted[0]", "invalid_request"],
    // 54 characters, 162 bytes.
    ["a CJK command past the byte bound", ["障".repeat(54)], "commandsExecuted[0]", "invalid_request"],
  ])("POST /api/gameplay rejects %s instead of cutting it", async (_label, commandsExecuted, path, code) => {
    const token = await getSessionStore().create("medium", "Bad Egress");
    const app = createApp();

    const response = await httpRequest(app, "POST", "/api/gameplay", {
      sessionToken: token,
      lifecycleState: "abandoned",
      nickname: "bad-commands",
      commandsExecuted,
    });

    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({
      code,
      fields: [expect.objectContaining({ path })],
    });
    expect(await getMetricsStore().getPlayerHistory("bad-commands")).toHaveLength(0);
  });

  it.each([
    ["a non-array list", "nope", "scoringEvents"],
    ["a null list", null, "scoringEvents"],
    ["a non-object event", ["bad-event"], "scoringEvents[0]"],
    ["an unknown type", [scoringEvent({ type: "refund" as ScoringEvent["type"] })], "scoringEvents[0].type"],
    ["an unknown dimension", [scoringEvent({ dimension: "speed" as ScoringEvent["dimension"] })], "scoringEvents[0].dimension"],
    ["fractional points", [scoringEvent({ points: 2.5 })], "scoringEvents[0].points"],
    ["negative points", [scoringEvent({ points: -3 })], "scoringEvents[0].points"],
    ["points above the dimension cap", [scoringEvent({ points: 26 })], "scoringEvents[0].points"],
    ["a reason past the bound", [scoringEvent({ reason: "x".repeat(MAX_SCORING_REASON_BYTES + 1) })], "scoringEvents[0].reason"],
    // 54 characters, 162 bytes: short in characters, too wide on the wire.
    ["a CJK reason past the byte bound", [scoringEvent({ reason: "障".repeat(54) })], "scoringEvents[0].reason"],
    ["a reason whose JSON escapes pass the byte bound", [scoringEvent({ reason: '"'.repeat(81) })], "scoringEvents[0].reason"],
    ["a missing timestamp", [{ ...scoringEvent(), timestamp: undefined }], "scoringEvents[0].timestamp"],
    ["a bad event after a good one", [scoringEvent(), { type: "bonus", points: 999 }], "scoringEvents[1].dimension"],
  ])("POST /api/gameplay rejects %s instead of dropping it", async (_label, scoringEvents, path) => {
    const token = await getSessionStore().create("medium", "Bad Egress");
    const app = createApp();

    const response = await httpRequest(app, "POST", "/api/gameplay", {
      sessionToken: token,
      lifecycleState: "abandoned",
      nickname: "bad-events",
      scoringEvents,
    });

    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({
      code: "invalid_request",
      fields: [expect.objectContaining({ path, code: "invalid" })],
    });
    expect(await getMetricsStore().getPlayerHistory("bad-events")).toHaveLength(0);
  });

  it("POST /api/gameplay refuses a null event list so a corrected completion still records the score", async () => {
    const token = await getSessionStore().create("hard", "Etcd Quorum Loss");
    const app = createApp();

    const nulled = await httpRequest(app, "POST", "/api/gameplay", {
      sessionToken: token,
      lifecycleState: "completed",
      nickname: "null-retry",
      scoringEvents: null,
    });
    expect(nulled.status).toBe(400);

    const retried = await httpRequest(app, "POST", "/api/gameplay", {
      sessionToken: token,
      lifecycleState: "completed",
      nickname: "null-retry",
      scoringEvents: buildSixtyEventGame(),
    });
    expect(retried.status).toBe(202);
    expect(retried.body.deduped).toBeUndefined();

    const history = await getMetricsStore().getPlayerHistory("null-retry");
    expect(history).toHaveLength(1);
    expect(history[0].scoreTotal).toBe(SIXTY_EVENT_GAME_SCORE.total);
  });

  it("a 60-event game scores the same on the client and on the leaderboard", async () => {
    const token = await getSessionStore().create("hard", "Etcd Quorum Loss");
    const app = createScoringApp();

    const telemetry = await httpRequest(app, "POST", "/api/gameplay", {
      sessionToken: token,
      lifecycleState: "completed",
      nickname: "parity-check",
      scoringEvents: buildSixtyEventGame(),
    });
    expect(telemetry.status).toBe(202);

    const submitted = await httpRequest(app, "POST", "/api/scores", {
      sessionToken: token,
      nickname: "parity-check",
    });

    expect(submitted.status).toBe(200);
    // frontend/src/stores/gameStore.test.ts asserts the client shows this
    // same score for the same 60 events.
    expect(submitted.body.score).toEqual(SIXTY_EVENT_GAME_SCORE);
    expect(submitted.body.grade).toBe(scoreToGrade(SIXTY_EVENT_GAME_SCORE.total));
  });

  it("POST /api/gameplay ignores dangerous metadata prototype keys", async () => {
    const token = await getSessionStore().create("easy", "The Sleeping Cluster");
    const app = createApp();

    const response = await httpRequest(app, "POST", "/api/gameplay", {
      sessionToken: token,
      lifecycleState: "started",
      nickname: "proto-safe",
      metadata: {
        safeKey: "kept",
        __proto__: { polluted: true },
        constructor: "drop-me",
        prototype: "drop-me-too",
      },
    });

    expect(response.status).toBe(202);

    const history = await getMetricsStore().getPlayerHistory("proto-safe");
    expect(history).toHaveLength(1);
    expect(history[0].metadata).toEqual({ safeKey: "kept" });
    expect(Object.prototype.hasOwnProperty.call(history[0].metadata ?? {}, "constructor")).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(history[0].metadata ?? {}, "prototype")).toBe(false);
  });

  it("POST /api/gameplay ignores duplicate lifecycle submissions for the same session", async () => {
    const token = await getSessionStore().create("easy", "The Sleeping Cluster");
    const app = createApp();

    const first = await httpRequest(app, "POST", "/api/gameplay", {
      sessionToken: token,
      lifecycleState: "completed",
      nickname: "dedupe-player",
    });
    const duplicate = await httpRequest(app, "POST", "/api/gameplay", {
      sessionToken: token,
      lifecycleState: "completed",
      nickname: "dedupe-player",
    });

    expect(first.status).toBe(202);
    expect(duplicate.status).toBe(202);
    expect(duplicate.body.deduped).toBe(true);

    const history = await getMetricsStore().getPlayerHistory("dedupe-player");
    expect(history).toHaveLength(1);
    expect(history[0].lifecycleState).toBe("completed");
  });

  it("POST /api/gameplay applies the gameplay telemetry rate limit", async () => {
    process.env.GAMEPLAY_TELEMETRY_RATE_LIMIT_MAX = "2";
    const token = await getSessionStore().create("easy", "The Sleeping Cluster");
    const app = createApp();

    expect((await httpRequest(app, "POST", "/api/gameplay", {
      sessionToken: token,
      lifecycleState: "started",
    })).status).toBe(202);

    expect((await httpRequest(app, "POST", "/api/gameplay", {
      sessionToken: token,
      lifecycleState: "abandoned",
    })).status).toBe(202);

    const limited = await httpRequest(app, "POST", "/api/gameplay", {
      sessionToken: token,
      lifecycleState: "completed",
    });

    expect(limited.status).toBe(429);
    expect(limited.body.error).toContain("Too many gameplay telemetry events");
  });

  it("POST /api/gameplay rate limit ignores spoofed x-forwarded-for headers", async () => {
    process.env.GAMEPLAY_TELEMETRY_RATE_LIMIT_MAX = "1";
    const token = await getSessionStore().create("easy", "The Sleeping Cluster");
    const app = createApp();

    expect((await httpRequest(app, "POST", "/api/gameplay", {
      sessionToken: token,
      lifecycleState: "started",
    }, {
      "x-forwarded-for": "1.1.1.1",
    })).status).toBe(202);

    const limited = await httpRequest(app, "POST", "/api/gameplay", {
      sessionToken: token,
      lifecycleState: "abandoned",
    }, {
      "x-forwarded-for": "203.0.113.25",
    });

    expect(limited.status).toBe(429);
    expect(limited.body.error).toContain("Too many gameplay telemetry events");
  });

  it("POST /api/gameplay rejects invalid session tokens", async () => {
    const app = createApp();

    const response = await httpRequest(app, "POST", "/api/gameplay", {
      sessionToken: "bad-token",
      lifecycleState: "started",
    });

    expect(response.status).toBe(403);
    expect(response.body.error).toContain("Invalid session token");
  });

  it("POST /api/gameplay still accepts a consumed session token", async () => {
    const token = await getSessionStore().create("easy", "The Sleeping Cluster");
    await getSessionStore().validateAndConsume(token);
    const app = createApp();

    const response = await httpRequest(app, "POST", "/api/gameplay", {
      sessionToken: token,
      lifecycleState: "completed",
      nickname: "after-submit",
    });

    expect(response.status).toBe(202);
    const history = await getMetricsStore().getPlayerHistory("after-submit");
    expect(history).toHaveLength(1);
    expect(history[0].sessionToken).toBe(token);
  });
});
