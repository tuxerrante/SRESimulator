import type { Server } from "node:http";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ANONYMOUS_PROOF_COOKIE } from "../../../shared/auth/constants";
import {
  createAnonymousProofToken,
  hashAnonymousProofUserAgent,
} from "../../../shared/auth/anonymous-proof";
import { postChatSSE, startLocalServer } from "./helpers";

/**
 * The per-session turn cap and the per-viewer daily share through the real
 * routes, the real budget and the configured session store (JSON by default,
 * Postgres under `make test-postgres`). Only the provider is faked: these are
 * the limits that decide whether a provider call happens at all, so the
 * provider is the one thing this suite must not need.
 */

const providerCalls = vi.hoisted(() => ({ chat: 0, command: 0 }));

vi.mock("../lib/ai-runtime", async () => {
  const actual = await vi.importActual<typeof import("../lib/ai-runtime")>("../lib/ai-runtime");
  return {
    ...actual,
    streamAiText: async function* () {
      providerCalls.chat += 1;
      yield "model reply";
    },
    generateAiText: async () => {
      providerCalls.command += 1;
      return "NAME     STATUS\nmaster-0 Ready";
    },
  };
});

const ENV: Record<string, string> = {
  AI_MOCK_MODE: "false",
  // Azure with the budget switched on explicitly: OpenRouter would warm its
  // key lookup over the network on the first charge.
  AI_PROVIDER: "azure",
  AI_AZURE_OPENAI_ENDPOINT: "https://example.invalid",
  AI_AZURE_OPENAI_API_KEY: "test-key",
  AI_AZURE_OPENAI_DEPLOYMENT: "test-deployment",
  AI_GLOBAL_BUDGET_ENABLED: "true",
  AI_GLOBAL_DAILY_MAX: "100",
  AI_GLOBAL_MINUTE_MAX: "1000",
  // 1% of 100 is 1, so the floor of 3 is what each viewer gets.
  AI_VIEWER_DAILY_SHARE_PERCENT: "1",
  AI_VIEWER_DAILY_MIN: "3",
  SESSION_AI_TURN_CAP_EASY: "2",
  // Lets requests carry a verifiable anonymous proof, so the rotation case
  // below rotates a real identity rather than an ignored cookie.
  ANTI_ABUSE_HMAC_SECRET: "session-limits-test-secret",
  SESSION_AI_TURN_CAP_MEDIUM: "60",
};

const USER_AGENT = "session-limits-test";
const savedEnv: Record<string, string | undefined> = {};
let baseUrl = "";
let server: Server | null = null;

async function createSession(
  difficulty: "easy" | "medium",
  githubUserId: string,
): Promise<string> {
  const { getSessionStore } = await import("../lib/storage");
  return getSessionStore().create({
    platform: "openshift",
    difficulty,
    scenarioTitle: "Session limits",
    trafficSource: "automated",
    identityKind: "github",
    githubUserId,
    githubLogin: `login-${githubUserId}`,
    persistentScoreEligible: false,
  });
}

function chat(sessionToken: string) {
  return postChatSSE(baseUrl, {
    sessionToken,
    messages: [{ role: "user", content: "What changed on the cluster?" }],
    scenario: null,
    currentPhase: "reading",
  });
}

async function createAnonymousSession(
  claimKey: string,
  difficulty: "easy" | "medium",
): Promise<string> {
  const { getSessionStore } = await import("../lib/storage");
  return getSessionStore().create({
    platform: "openshift",
    difficulty,
    scenarioTitle: "Session limits",
    trafficSource: "automated",
    identityKind: "anonymous",
    anonymousClaimKey: claimKey,
    persistentScoreEligible: false,
  });
}

/** A valid anonymous proof cookie for a brand-new browser fingerprint. */
function freshAnonymousProofCookie(): string {
  const now = Date.now();
  const token = createAnonymousProofToken(
    {
      fingerprintHash: crypto.randomUUID(),
      userAgentHash: hashAnonymousProofUserAgent(USER_AGENT),
      issuedAt: now,
      expiresAt: now + 60_000,
    },
    ENV.ANTI_ABUSE_HMAC_SECRET,
  );
  return `${ANONYMOUS_PROOF_COOKIE}=${token}`;
}

async function command(
  sessionToken: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(`${baseUrl}/api/command`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "User-Agent": USER_AGENT, ...headers },
    body: JSON.stringify({ sessionToken, command: "oc get nodes", type: "oc", scenario: null }),
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

beforeAll(async () => {
  for (const [key, value] of Object.entries(ENV)) {
    savedEnv[key] = process.env[key];
    process.env[key] = value;
  }

  const { initStorage } = await import("../lib/storage");
  await initStorage();
  const { default: express } = await import("express");
  const { chatRouter } = await import("../routes/chat");
  const { commandRouter } = await import("../routes/command");
  const { gameplayRouter } = await import("../routes/gameplay");
  const { scoresRouter } = await import("../routes/scores");

  const app = express();
  app.use(express.json());
  app.use("/api/chat", chatRouter);
  app.use("/api/command", commandRouter);
  app.use("/api/gameplay", gameplayRouter);
  app.use("/api/scores", scoresRouter);
  const started = await startLocalServer(app);
  baseUrl = started.url;
  server = started.server;
}, 120_000);

afterAll(() => {
  server?.close();
  server = null;
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

beforeEach(() => {
  providerCalls.chat = 0;
  providerCalls.command = 0;
});

describe("per-session AI turn cap", () => {
  it("ends the session gracefully once its turns are spent, and the score still submits", async () => {
    const sessionToken = await createSession("easy", `cap-${Date.now()}`);

    expect((await chat(sessionToken)).rawBody).toContain("model reply");
    expect((await command(sessionToken)).body.output).toContain("master-0");

    const closingChat = await chat(sessionToken);
    expect(closingChat.status).toBe(200);
    expect(closingChat.done).toBe(true);
    expect(closingChat.chunks.map((chunk) => JSON.parse(chunk))).toEqual([
      { text: expect.stringContaining("Session limit reached") },
      { sessionLimitReached: true, aiTurnCap: 2 },
    ]);

    const closingCommand = await command(sessionToken);
    expect(closingCommand.status).toBe(200);
    expect(closingCommand.body).toMatchObject({
      mode: "session_limit",
      sessionLimitReached: true,
      aiTurnCap: 2,
    });

    // Exactly the two turns the cap allows reached the provider.
    expect(providerCalls).toEqual({ chat: 1, command: 1 });

    // "Here's your score": the capped session is still a live session for the
    // completion telemetry and the score submission the score screen makes.
    const telemetry = await fetch(`${baseUrl}/api/gameplay`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sessionToken,
        lifecycleState: "completed",
        commandCount: 1,
        durationMs: 60_000,
        scoringEvents: [
          { type: "bonus", dimension: "safety", points: 10, reason: "safe", timestamp: Date.now() },
        ],
      }),
    });
    expect(telemetry.status).toBe(202);

    // A second session that is never completed, to show idle still refuses
    // telemetry that is new rather than an acknowledgement.
    const neverCompleted = await createSession("easy", `idle-${Date.now()}`);

    // The player then leaves the score screen open past the 2h idle timeout.
    // Idle ends play, not scoring: the ended game still submits.
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.now() + 3 * 60 * 60 * 1000);
      expect((await chat(sessionToken)).status).toBe(403);

      const postGameplay = (token: string, lifecycleState: string) =>
        fetch(`${baseUrl}/api/gameplay`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ sessionToken: token, lifecycleState }),
        });
      // The score screen waits for this acknowledgement before submitting.
      const ack = await postGameplay(sessionToken, "completed");
      expect(ack.status).toBe(202);
      expect(await ack.json()).toEqual({ ok: true, deduped: true });
      expect((await postGameplay(sessionToken, "abandoned")).status).toBe(403);
      expect((await postGameplay(neverCompleted, "completed")).status).toBe(403);
      expect((await postGameplay(neverCompleted, "started")).status).toBe(403);

      const score = await fetch(`${baseUrl}/api/scores`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionToken }),
      });
      expect(score.status).toBe(200);
      expect(((await score.json()) as { mode: string }).mode).toBe("ephemeral");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("per-viewer daily AI share", () => {
  it("ends the game of the viewer whose share is spent while another viewer keeps the provider", async () => {
    const seed = Date.now();
    const alice = await createSession("medium", `alice-${seed}`);
    const bob = await createSession("medium", `bob-${seed}`);

    for (let i = 0; i < 3; i += 1) {
      expect((await command(alice)).body).toMatchObject({ exitCode: 0 });
    }
    const spent = await command(alice);
    const other = await command(bob);

    expect(spent.status).toBe(200);
    expect(spent.body).toMatchObject({
      output: expect.stringContaining("Your share of today's AI budget is spent"),
      mode: "refused",
      sessionLimitReached: true,
    });
    expect(other.body).toMatchObject({ exitCode: 0 });
    expect(providerCalls.command).toBe(4);

    // The refused turn reached no provider, so it is not charged to the
    // session: three turns spent, not four.
    const { getSessionStore } = await import("../lib/storage");
    expect((await getSessionStore().get(alice))!.aiTurns).toBe(3);
  });

  it("keeps an anonymous session on one share however often its cookie is rotated", async () => {
    // Cap 2 on Easy would end the session first, so this case runs Medium.
    const token = await createAnonymousSession(`claim-${Date.now()}`, "medium");

    // Every request arrives as a brand-new browser. Keyed on the request, each
    // would open a fresh share; keyed on the session's claim key, they share one.
    for (let i = 0; i < 3; i += 1) {
      const granted = await command(token, { cookie: freshAnonymousProofCookie() });
      expect(granted.body).toMatchObject({ exitCode: 0 });
    }
    const rotated = await command(token, { cookie: freshAnonymousProofCookie() });

    expect(rotated.body).toMatchObject({
      output: expect.stringContaining("Your share of today's AI budget is spent"),
      mode: "refused",
      sessionLimitReached: true,
    });
    expect(providerCalls.command).toBe(3);
  });
});
