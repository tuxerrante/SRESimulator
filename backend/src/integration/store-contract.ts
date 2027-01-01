import { describe, expect, it, beforeAll, afterAll, vi } from "vitest";
import type {
  IAnonymousTrialStore,
  ILeaderboardStore,
  IMetricsStore,
  IPlayerStore,
  ISessionStore,
} from "../lib/storage/types";

/**
 * The behavioural contract a SQL storage backend must satisfy, run against a
 * real server. Anything backend-specific belongs in that backend's own test
 * file.
 */

export interface StoreContractStores {
  sessions: ISessionStore;
  leaderboard: ILeaderboardStore;
  metrics: IMetricsStore;
  players: IPlayerStore;
  anonymousTrials: IAnonymousTrialStore;
}

/**
 * Rows the suite created, for the driver to delete. Integration runs share a
 * database with whatever else is in it, so cleanup is by tracked key rather
 * than by truncation.
 */
export interface StoreContractTracker {
  sessionTokens: string[];
  nicknames: string[];
  githubUserIds: string[];
  claimKeys: string[];
}

export interface StoreContractDriver {
  /** Appears in every describe block, so a failure names its backend. */
  backendName: string;
  /** True when this backend is not the one under test in this run. */
  skip: boolean;
  /** Connect, migrate, and hand back the stores. */
  setup(): Promise<StoreContractStores>;
  /** Called twice in a row to prove the migration runner is idempotent. */
  runMigrations(): Promise<void>;
  /** Delete the tracked rows, then close the pool. */
  teardown(tracked: StoreContractTracker): Promise<void>;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The case of a UUID carries no meaning, so every identifier comparison in this
 * suite folds case rather than asserting one spelling.
 */
function sameId(a: string | undefined, b: string): boolean {
  return a?.toLowerCase() === b.toLowerCase();
}

export function runStoreContractSuite(driver: StoreContractDriver): void {
  const { backendName, skip } = driver;

  const tracked: StoreContractTracker = {
    sessionTokens: [],
    nicknames: [],
    githubUserIds: [],
    claimKeys: [],
  };

  let stores: StoreContractStores;

  function shortId(prefix: string): string {
    const suffix = Date.now().toString(36).slice(-6);
    return `${prefix}${suffix}`.slice(0, 20);
  }

  function trackNickname(nick: string): string {
    tracked.nicknames.push(nick);
    return nick;
  }

  function trackGithubUserId(githubUserId: string): string {
    tracked.githubUserIds.push(githubUserId);
    return githubUserId;
  }

  function trackClaimKey(claimKey: string): string {
    tracked.claimKeys.push(claimKey);
    return claimKey;
  }

  function githubIdentity(seed: string) {
    const githubUserId = trackGithubUserId(`gh-${seed}`.slice(0, 64));
    return {
      identityKind: "github" as const,
      githubUserId,
      githubLogin: `login-${seed}`.slice(0, 255),
    };
  }

  beforeAll(async () => {
    if (skip) return;
    stores = await driver.setup();
  });

  afterAll(async () => {
    if (skip) return;
    await driver.teardown(tracked);
  });

  describe.skipIf(skip)(`${backendName} session store (real SQL)`, () => {
    it("creates a session and validates+consumes it", async () => {
      const token = await stores.sessions.create("easy", "The Sleeping Cluster", "automated");
      tracked.sessionTokens.push(token);
      expect(token).toMatch(UUID_RE);

      const session = await stores.sessions.validateAndConsume(token);
      expect(session).not.toBeNull();
      expect(sameId(session!.token, token)).toBe(true);
      expect(session!.difficulty).toBe("easy");
      expect(session!.scenarioTitle).toBe("The Sleeping Cluster");
      expect(session!.used).toBe(true);
      expect(session!.startTime).toBeGreaterThan(0);
      expect(session!.identityKind).toBe("anonymous");
      expect(session!.persistentScoreEligible).toBe(false);
    });

    it("gets a session without consuming it", async () => {
      const token = await stores.sessions.create("hard", "Etcd Quorum Loss");
      tracked.sessionTokens.push(token);

      const session = await stores.sessions.get(token);
      expect(session).not.toBeNull();
      expect(sameId(session!.token, token)).toBe(true);
      expect(session!.difficulty).toBe("hard");
      expect(session!.used).toBe(false);
    });

    it("returns null when consuming an already-used token", async () => {
      const token = await stores.sessions.create("medium", "Bad Egress");
      tracked.sessionTokens.push(token);
      await stores.sessions.validateAndConsume(token);
      const second = await stores.sessions.validateAndConsume(token);
      expect(second).toBeNull();
    });

    it("returns null for a nonexistent token", async () => {
      const result = await stores.sessions.validateAndConsume(
        "00000000-0000-0000-0000-000000000000",
      );
      expect(result).toBeNull();
    });

    it("returns null for a token that is not a UUID at all", async () => {
      // Postgres raises 22P02 for a malformed uuid rather than returning no
      // rows, and the token can be attacker-supplied.
      await expect(stores.sessions.get("' OR 1=1 --")).resolves.toBeNull();
      await expect(stores.sessions.validateAndConsume("not-a-uuid")).resolves.toBeNull();
    });

    it("round-trips a GitHub-backed session with its identity columns", async () => {
      const identity = githubIdentity(shortId("sess"));
      const token = await stores.sessions.create({
        platform: "aks",
        difficulty: "medium",
        scenarioId: "scn-contract",
        scenarioTitle: "Permission Drift",
        scenarioPayload: JSON.stringify({ seeded: true }),
        ...identity,
        persistentScoreEligible: true,
      });
      tracked.sessionTokens.push(token);

      const session = await stores.sessions.get(token);
      expect(session).not.toBeNull();
      expect(session!.platform).toBe("aks");
      expect(session!.scenarioId).toBe("scn-contract");
      expect(session!.scenarioPayload).toBe(JSON.stringify({ seeded: true }));
      expect(session!.identityKind).toBe("github");
      expect(session!.githubUserId).toBe(identity.githubUserId);
      expect(session!.githubLogin).toBe(identity.githubLogin);
      expect(session!.persistentScoreEligible).toBe(true);
    });

    it("starts a session with no AI turns and its activity at creation", async () => {
      const before = Date.now();
      const token = await stores.sessions.create("easy", "The Sleeping Cluster");
      tracked.sessionTokens.push(token);

      const session = await stores.sessions.get(token);
      expect(session!.aiTurns).toBe(0);
      expect(session!.lastActivityAt).toBeGreaterThanOrEqual(before);
      expect(session!.lastActivityAt).toBe(session!.startTime);
    });

    it("counts concurrent AI turns exactly and hands one back", async () => {
      const token = await stores.sessions.create("medium", "Bad Egress");
      tracked.sessionTokens.push(token);

      const outcomes = await Promise.all(
        Array.from({ length: 5 }, () => stores.sessions.reserveAiTurn(token, 60)),
      );
      expect(outcomes).toEqual(Array(5).fill("reserved"));
      expect((await stores.sessions.get(token))!.aiTurns).toBe(5);

      await stores.sessions.releaseAiTurn(token);
      expect((await stores.sessions.get(token))!.aiTurns).toBe(4);
    });

    it("lets exactly one of several concurrent reservations take the last turn", async () => {
      const token = await stores.sessions.create("easy", "The Sleeping Cluster");
      tracked.sessionTokens.push(token);
      // Two turns spent against a cap of three: one turn left.
      await stores.sessions.reserveAiTurn(token, 3);
      await stores.sessions.reserveAiTurn(token, 3);

      const outcomes = await Promise.all(
        Array.from({ length: 6 }, () => stores.sessions.reserveAiTurn(token, 3)),
      );

      // The cap is in the write's predicate, so the losers wrote nothing:
      // the count sits exactly at the cap and nothing needs handing back.
      expect(outcomes.filter((outcome) => outcome === "reserved")).toHaveLength(1);
      expect(outcomes.filter((outcome) => outcome === "capped")).toHaveLength(5);
      expect((await stores.sessions.get(token))!.aiTurns).toBe(3);
    });

    it("never releases a turn below zero", async () => {
      const token = await stores.sessions.create("easy", "Master Down");
      tracked.sessionTokens.push(token);

      await stores.sessions.releaseAiTurn(token);
      expect((await stores.sessions.get(token))!.aiTurns).toBe(0);
    });

    it("refuses to count a turn on a consumed or unknown session", async () => {
      const token = await stores.sessions.create("easy", "Invalid SKU");
      tracked.sessionTokens.push(token);
      await stores.sessions.validateAndConsume(token);

      await expect(stores.sessions.reserveAiTurn(token, 40)).resolves.toBe("not-live");
      await expect(
        stores.sessions.reserveAiTurn("00000000-0000-0000-0000-000000000000", 40),
      ).resolves.toBe("not-live");
      await expect(stores.sessions.reserveAiTurn("not-a-uuid", 40)).resolves.toBe("not-live");
    });

    it("expires an idle session while an active one started at the same time lives on", async () => {
      const previousIdle = process.env.SESSION_IDLE_TIMEOUT_MS;
      process.env.SESSION_IDLE_TIMEOUT_MS = String(2 * 60 * 60 * 1000);
      const idleToken = await stores.sessions.create("hard", "The Partition Hang");
      const activeToken = await stores.sessions.create("hard", "Cosmos DB Flood");
      tracked.sessionTokens.push(idleToken, activeToken);

      // Only Date is faked: the driver's sockets keep their real timers.
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        const start = Date.now();
        vi.setSystemTime(start + 90 * 60 * 1000);
        await expect(stores.sessions.reserveAiTurn(activeToken, 80)).resolves.toBe("reserved");
        vi.setSystemTime(start + 150 * 60 * 1000);
        await stores.sessions.touch(idleToken);
        await stores.sessions.touch(activeToken);

        // 150 minutes without a request is past the 2h idle timeout, so the
        // idle session is gone for every operation; the active one was last
        // seen 60 minutes ago.
        await expect(stores.sessions.get(idleToken)).resolves.toBeNull();
        await expect(stores.sessions.reserveAiTurn(idleToken, 80)).resolves.toBe("not-live");
        await expect(stores.sessions.validateAndConsume(idleToken)).resolves.toBeNull();

        // Idle ends play, not scoring: until the hard TTL the row is still
        // there for a score submission, which reads with `includeIdle`.
        const forScoring = await stores.sessions.get(idleToken, { includeIdle: true });
        expect(forScoring).not.toBeNull();
        expect(forScoring!.used).toBe(false);
        const consumed = await stores.sessions.validateAndConsume(idleToken, { includeIdle: true });
        expect(consumed!.used).toBe(true);

        const active = await stores.sessions.get(activeToken);
        expect(active).not.toBeNull();
        expect(active!.aiTurns).toBe(1);
        expect(active!.lastActivityAt).toBe(start + 150 * 60 * 1000);
      } finally {
        vi.useRealTimers();
        if (previousIdle === undefined) delete process.env.SESSION_IDLE_TIMEOUT_MS;
        else process.env.SESSION_IDLE_TIMEOUT_MS = previousIdle;
      }
    });
  });

  describe.skipIf(skip)(`${backendName} leaderboard store (real SQL)`, () => {
    it("adds an entry and retrieves it from the leaderboard", async () => {
      const entry = {
        id: crypto.randomUUID(),
        nickname: trackNickname(shortId("t")),
        platform: "openshift" as const,
        difficulty: "easy" as const,
        score: {
          efficiency: 20,
          safety: 22,
          documentation: 18,
          accuracy: 25,
          total: 85,
        },
        grade: "A",
        commandCount: 4,
        durationMs: 120_000,
        scenarioTitle: "The Sleeping Cluster",
        ...githubIdentity(shortId("t1")),
        timestamp: Date.now(),
      };

      const returned = await stores.leaderboard.addEntry(entry);
      expect(returned.id).toBe(entry.id);

      const entries = await stores.leaderboard.getLeaderboard({ difficulty: "easy" });
      const found = entries.find((e) => sameId(e.id, entry.id));
      expect(found).toBeDefined();
      expect(found!.nickname).toBe(entry.nickname);
      expect(found!.score.total).toBe(85);
      expect(found!.trafficSource).toBe("player");
      // BIGINT arrives as a string from `pg`, so this is a real coercion check.
      expect(found!.durationMs).toBe(120_000);
    });

    it("upserts when the same identity posts a higher score", async () => {
      const nick = trackNickname(shortId("u"));
      const identity = githubIdentity(shortId("u1"));

      await stores.leaderboard.addEntry({
        id: crypto.randomUUID(),
        nickname: nick,
        platform: "openshift",
        difficulty: "hard",
        score: {
          efficiency: 10,
          safety: 10,
          documentation: 10,
          accuracy: 10,
          total: 40,
        },
        grade: "C",
        commandCount: 12,
        durationMs: 300_000,
        scenarioTitle: "Etcd Quorum Loss",
        ...identity,
        timestamp: Date.now(),
      });

      const upgradedId = crypto.randomUUID();
      await stores.leaderboard.addEntry({
        id: upgradedId,
        nickname: nick,
        platform: "openshift",
        difficulty: "hard",
        score: {
          efficiency: 25,
          safety: 25,
          documentation: 25,
          accuracy: 25,
          total: 100,
        },
        grade: "A+",
        commandCount: 3,
        durationMs: 60_000,
        scenarioTitle: "Etcd Quorum Loss",
        ...identity,
        timestamp: Date.now(),
      });

      const entries = await stores.leaderboard.getLeaderboard({ difficulty: "hard" });
      const found = entries.find((e) => e.nickname === nick);
      expect(found).toBeDefined();
      expect(found!.score.total).toBe(100);
      expect(sameId(found!.id, upgradedId)).toBe(true);
    });

    it("keeps the better score when a lower one is posted afterwards", async () => {
      const nick = trackNickname(shortId("keep"));
      const identity = githubIdentity(shortId("k1"));

      const bestId = crypto.randomUUID();
      await stores.leaderboard.addEntry({
        id: bestId,
        nickname: nick,
        platform: "aks",
        difficulty: "medium",
        score: { efficiency: 25, safety: 25, documentation: 25, accuracy: 25, total: 100 },
        grade: "A+",
        commandCount: 3,
        durationMs: 60_000,
        scenarioTitle: "Bad Egress",
        ...identity,
        timestamp: Date.now(),
      });

      await stores.leaderboard.addEntry({
        id: crypto.randomUUID(),
        nickname: nick,
        platform: "aks",
        difficulty: "medium",
        score: { efficiency: 5, safety: 5, documentation: 5, accuracy: 5, total: 20 },
        grade: "D",
        commandCount: 30,
        durationMs: 600_000,
        scenarioTitle: "Bad Egress",
        ...identity,
        timestamp: Date.now(),
      });

      // The conditional upsert is the part most easily lost in translation:
      // a plain DO UPDATE would happily overwrite a personal best with a worse
      // run, and nothing would error.
      const entries = await stores.leaderboard.getLeaderboard({
        difficulty: "medium",
        platform: "aks",
      });
      const found = entries.find((e) => e.nickname === nick);
      expect(found).toBeDefined();
      expect(found!.score.total).toBe(100);
      expect(sameId(found!.id, bestId)).toBe(true);
    });

    it("getHallOfFame returns aggregated composite scores", async () => {
      const nick = trackNickname(shortId("f"));
      const identity = githubIdentity(shortId("hof"));

      for (const diff of ["easy", "medium"] as const) {
        await stores.leaderboard.addEntry({
          id: crypto.randomUUID(),
          nickname: nick,
          platform: "openshift",
          difficulty: diff,
          score: {
            efficiency: 20,
            safety: 20,
            documentation: 20,
            accuracy: 20,
            total: 80,
          },
          grade: "B",
          commandCount: 5,
          durationMs: 90_000,
          scenarioTitle: `Scenario ${diff}`,
          ...identity,
          timestamp: Date.now(),
        });
      }

      const fame = await stores.leaderboard.getHallOfFame("openshift");
      const found = fame.find((f) => f.nickname === nick);
      expect(found).toBeDefined();
      expect(found!.compositeScore).toBe(160);
      expect(found!.scores.easy).toBe(80);
      expect(found!.scores.medium).toBe(80);
    });

    it("keeps automated and player rows separate for the same nickname and difficulty", async () => {
      const nick = trackNickname(shortId("mix"));
      const automatedIdentity = githubIdentity(shortId("auto"));
      const playerIdentity = githubIdentity(shortId("play"));

      await stores.leaderboard.addEntry({
        id: crypto.randomUUID(),
        nickname: nick,
        platform: "openshift",
        difficulty: "hard",
        score: {
          efficiency: 25,
          safety: 25,
          documentation: 25,
          accuracy: 25,
          total: 100,
        },
        grade: "A+",
        commandCount: 1,
        durationMs: 30_000,
        scenarioTitle: "Etcd Quorum Loss",
        trafficSource: "automated",
        ...automatedIdentity,
        timestamp: Date.now(),
      });

      await stores.leaderboard.addEntry({
        id: crypto.randomUUID(),
        nickname: nick,
        platform: "openshift",
        difficulty: "hard",
        score: {
          efficiency: 10,
          safety: 10,
          documentation: 10,
          accuracy: 10,
          total: 40,
        },
        grade: "C",
        commandCount: 12,
        durationMs: 300_000,
        scenarioTitle: "Etcd Quorum Loss",
        trafficSource: "player",
        ...playerIdentity,
        timestamp: Date.now(),
      });

      const entries = await stores.leaderboard.getLeaderboard({ difficulty: "hard" });
      const found = entries.find((e) => e.nickname === nick);
      expect(found).toBeDefined();
      expect(found!.trafficSource).toBe("player");
      expect(found!.score.total).toBe(40);
    });
  });

  describe.skipIf(skip)(`${backendName} player store (real SQL)`, () => {
    it("upserts and reads back a GitHub player profile", async () => {
      const githubUserId = trackGithubUserId(`gh-player-${Date.now().toString(36)}`);

      const saved = await stores.players.upsertGithubViewer({
        kind: "github",
        githubUserId,
        githubLogin: `login-${githubUserId}`,
        displayName: "The Octocat",
        avatarUrl: null,
      });

      expect(saved.githubUserId).toBe(githubUserId);

      const loaded = await stores.players.getByGithubUserId(githubUserId);
      expect(loaded).not.toBeNull();
      expect(loaded!.githubLogin).toBe(`login-${githubUserId}`);
      expect(loaded!.displayName).toBe("The Octocat");
    });

    it("overwrites the profile on a second upsert", async () => {
      const githubUserId = trackGithubUserId(`gh-rename-${Date.now().toString(36)}`);

      await stores.players.upsertGithubViewer({
        kind: "github",
        githubUserId,
        githubLogin: "before",
        displayName: "Before",
        avatarUrl: null,
      });
      await stores.players.upsertGithubViewer({
        kind: "github",
        githubUserId,
        githubLogin: "after",
        displayName: "After",
        avatarUrl: "https://example.invalid/a.png",
      });

      const loaded = await stores.players.getByGithubUserId(githubUserId);
      expect(loaded!.githubLogin).toBe("after");
      expect(loaded!.displayName).toBe("After");
      expect(loaded!.avatarUrl).toBe("https://example.invalid/a.png");
    });

    it("returns null for an unknown player", async () => {
      await expect(
        stores.players.getByGithubUserId(`gh-absent-${Date.now().toString(36)}`),
      ).resolves.toBeNull();
    });
  });

  describe.skipIf(skip)(`${backendName} anonymous trial store (real SQL)`, () => {
    it("reserves claim keys atomically and rejects a second reservation", async () => {
      const claimKeys = [
        trackClaimKey(`claim-a-${Date.now().toString(36)}`),
        trackClaimKey(`claim-b-${Date.now().toString(36)}`),
      ];
      const claim = {
        claimKey: claimKeys[0],
        createdAt: Date.now(),
        expiresAt: Date.now() + 60_000,
      };

      const first = await stores.anonymousTrials.reserveClaimKeys(claimKeys, claim);
      const second = await stores.anonymousTrials.reserveClaimKeys(claimKeys, claim);

      expect(first).toBe(true);
      expect(second).toBe(false);
      expect(await stores.anonymousTrials.hasActiveClaim(claimKeys[0], claim.createdAt)).toBe(true);
      expect(await stores.anonymousTrials.hasActiveClaim(claimKeys[1], claim.createdAt)).toBe(true);
    });

    it("lets exactly one of several concurrent reservations win", async () => {
      const stamp = Date.now().toString(36);
      const claimKeys = [trackClaimKey(`claim-race-a-${stamp}`), trackClaimKey(`claim-race-b-${stamp}`)];
      const claim = {
        claimKey: claimKeys[0],
        createdAt: Date.now(),
        expiresAt: Date.now() + 60_000,
      };

      const results = await Promise.all(
        Array.from({ length: 5 }, () => stores.anonymousTrials.reserveClaimKeys(claimKeys, claim)),
      );

      expect(results.filter(Boolean)).toHaveLength(1);
    });

    it("does not leave a partial reservation behind when one key is taken", async () => {
      const stamp = Date.now().toString(36);
      const taken = trackClaimKey(`claim-taken-${stamp}`);
      const free = trackClaimKey(`claim-free-${stamp}`);
      const claim = { claimKey: taken, createdAt: Date.now(), expiresAt: Date.now() + 60_000 };

      expect(await stores.anonymousTrials.reserveClaimKeys([taken], claim)).toBe(true);
      expect(await stores.anonymousTrials.reserveClaimKeys([taken, free], claim)).toBe(false);

      // All-or-nothing: the caller was told no, so `free` must still be free.
      // Without a transaction around the upsert this leaks a claim on every
      // partially-contended request.
      expect(await stores.anonymousTrials.hasActiveClaim(free, claim.createdAt)).toBe(false);
    });

    it("lets an expired claim be reserved again", async () => {
      const key = trackClaimKey(`claim-exp-${Date.now().toString(36)}`);
      const now = Date.now();

      expect(
        await stores.anonymousTrials.reserveClaimKeys([key], {
          claimKey: key,
          createdAt: now - 120_000,
          expiresAt: now - 60_000,
        }),
      ).toBe(true);
      expect(await stores.anonymousTrials.hasActiveClaim(key, now)).toBe(false);
      expect(
        await stores.anonymousTrials.reserveClaimKeys([key], {
          claimKey: key,
          createdAt: now,
          expiresAt: now + 60_000,
        }),
      ).toBe(true);
    });

    it("releases claim keys", async () => {
      const key = trackClaimKey(`claim-rel-${Date.now().toString(36)}`);
      const claim = { claimKey: key, createdAt: Date.now(), expiresAt: Date.now() + 60_000 };

      await stores.anonymousTrials.createOrRefreshClaim(claim);
      expect(await stores.anonymousTrials.hasActiveClaim(key, claim.createdAt)).toBe(true);

      await stores.anonymousTrials.releaseClaimKeys([key]);
      expect(await stores.anonymousTrials.hasActiveClaim(key, claim.createdAt)).toBe(false);
    });
  });

  describe.skipIf(skip)(`${backendName} metrics store (real SQL)`, () => {
    it("records gameplay and retrieves player history", async () => {
      const nick = trackNickname(shortId("m"));

      await stores.metrics.recordGameplay({
        nickname: nick,
        difficulty: "easy",
        scenarioTitle: "Master Down",
        lifecycleState: "completed",
        commandCount: 2,
        commandsExecuted: ["oc get nodes", "oc get pods -A"],
        scoringEvents: [{ type: "safety", points: 5 }],
        chatMessageCount: 8,
        aiPromptTokens: 3000,
        aiCompletionTokens: 1500,
        durationMs: 120_000,
        scoreTotal: 88,
        grade: "B",
        completed: true,
        trafficSource: "automated",
        metadata: { version: "test" },
      });

      const history = await stores.metrics.getPlayerHistory(nick);
      expect(history).toHaveLength(1);

      const record = history[0];
      expect(record.nickname).toBe(nick);
      expect(record.difficulty).toBe("easy");
      expect(record.lifecycleState).toBe("completed");
      expect(record.commandCount).toBe(2);
      // JSON round trip through `jsonb`, which the driver hands back parsed.
      expect(record.commandsExecuted).toEqual(["oc get nodes", "oc get pods -A"]);
      expect(record.scoringEvents).toEqual([{ type: "safety", points: 5 }]);
      expect(record.chatMessageCount).toBe(8);
      expect(record.durationMs).toBe(120_000);
      expect(record.scoreTotal).toBe(88);
      expect(record.grade).toBe("B");
      expect(record.completed).toBe(true);
      expect(record.trafficSource).toBe("automated");
      expect(record.metadata).toEqual({ version: "test" });
    });

    it("stores text Postgres would reject: NUL and a command cut mid-emoji", async () => {
      const nick = trackNickname(shortId("enc"));
      // sanitizeCommands cuts at 200 UTF-16 units, which can split a
      // surrogate pair; NUL is valid JSON.
      await stores.metrics.recordGameplay({
        nickname: nick,
        commandsExecuted: ["oc get pods \ud83d", "a\u0000b"],
        metadata: { note: "x\u0000\ud83d" },
      });

      const history = await stores.metrics.getPlayerHistory(nick);
      expect(history).toHaveLength(1);
      expect(history[0].commandsExecuted).toHaveLength(2);
    });

    it("stores a nickname as long as the longest GitHub login", async () => {
      const nick = trackNickname(shortId("max").padEnd(39, "x"));
      await stores.metrics.recordGameplay({ nickname: nick });

      const history = await stores.metrics.getPlayerHistory(nick);
      expect(history).toHaveLength(1);
      expect(history[0].nickname).toBe(nick);
    });

    it("handles empty/default gameplay fields", async () => {
      // A nickname is the only field set, so teardown can delete the row.
      const nick = trackNickname(shortId("dflt"));
      await stores.metrics.recordGameplay({ nickname: nick });

      const history = await stores.metrics.getPlayerHistory(nick);
      expect(history).toHaveLength(1);
      expect(history[0]).toMatchObject({
        nickname: nick,
        platform: "openshift",
        trafficSource: "player",
        lifecycleState: "completed",
        commandCount: 0,
        commandsExecuted: [],
        scoringEvents: [],
        chatMessageCount: 0,
        completed: true,
        metadata: {},
      });
      expect(history[0].difficulty ?? null).toBeNull();
      expect(history[0].scoreTotal ?? null).toBeNull();
    });

    it("dedupes duplicate lifecycle inserts for the same session token", async () => {
      const nick = trackNickname(shortId("d"));
      const sessionToken = await stores.sessions.create("medium", "Bad Egress");
      tracked.sessionTokens.push(sessionToken);

      const event = {
        sessionToken,
        nickname: nick,
        difficulty: "medium" as const,
        scenarioTitle: "Bad Egress",
        lifecycleState: "completed" as const,
        completed: true,
      };

      await stores.metrics.recordGameplay(event);
      await expect(stores.metrics.recordGameplay(event)).resolves.not.toThrow();

      const history = await stores.metrics.getPlayerHistory(nick);
      expect(
        history.filter(
          (record) =>
            sameId(record.sessionToken, sessionToken) &&
            record.lifecycleState === "completed",
        ),
      ).toHaveLength(1);
    });

    it("reports lifecycle events and the latest row for a session", async () => {
      const nick = trackNickname(shortId("lc"));
      const sessionToken = await stores.sessions.create("easy", "Invalid SKU");
      tracked.sessionTokens.push(sessionToken);

      await stores.metrics.recordGameplay({
        sessionToken,
        nickname: nick,
        difficulty: "easy",
        scenarioTitle: "Invalid SKU",
        lifecycleState: "started",
      });

      expect(await stores.metrics.hasLifecycleEvent(sessionToken, "started")).toBe(true);
      expect(await stores.metrics.hasLifecycleEvent(sessionToken, "completed")).toBe(false);
      expect(await stores.metrics.getLatestCompletedBySessionToken(sessionToken)).toBeNull();

      await stores.metrics.recordGameplay({
        sessionToken,
        nickname: nick,
        difficulty: "easy",
        scenarioTitle: "Invalid SKU",
        lifecycleState: "completed",
        scoreTotal: 77,
        grade: "C",
        completed: true,
      });

      // A terminal state outranks `started` regardless of insertion order, so
      // this is an ordering assertion, not just a "latest row" one.
      const latest = await stores.metrics.getLatestBySessionToken(sessionToken);
      expect(latest).not.toBeNull();
      expect(latest!.lifecycleState).toBe("completed");
      expect(latest!.scoreTotal).toBe(77);

      const completed = await stores.metrics.getLatestCompletedBySessionToken(sessionToken);
      expect(completed).not.toBeNull();
      expect(completed!.grade).toBe("C");
    });

    it("returns null for a session with no recorded gameplay", async () => {
      const sessionToken = await stores.sessions.create("hard", "The Partition Hang");
      tracked.sessionTokens.push(sessionToken);

      expect(await stores.metrics.getLatestBySessionToken(sessionToken)).toBeNull();
      expect(await stores.metrics.getLatestCompletedBySessionToken(sessionToken)).toBeNull();
      expect(await stores.metrics.hasLifecycleEvent(sessionToken, "started")).toBe(false);
    });

    it("builds gameplay analytics with rates and an ISO-8601 timestamp", async () => {
      const nick = trackNickname(shortId("an"));
      const sessionToken = await stores.sessions.create("easy", "Master Down");
      tracked.sessionTokens.push(sessionToken);

      await stores.metrics.recordGameplay({
        sessionToken,
        platform: "aks",
        nickname: nick,
        difficulty: "easy",
        scenarioTitle: "Master Down",
        lifecycleState: "completed",
        trafficSource: "player",
        commandCount: 4,
        chatMessageCount: 2,
        durationMs: 60_000,
        scoreTotal: 70,
        grade: "B",
        completed: true,
      });

      const analytics = await stores.metrics.getGameplayAnalytics({ platform: "aks" });

      expect(analytics.summary.totalSessions).toBeGreaterThanOrEqual(1);
      expect(analytics.summary.completedSessions).toBeGreaterThanOrEqual(1);
      expect(analytics.summary.completionRate).toBeGreaterThan(0);
      expect(analytics.byPlatform.every((row) => row.platform === "aks")).toBe(true);

      const recent = analytics.recentSessions.find((row) => row.nickname === nick);
      expect(recent).toBeDefined();
      // Rendered by `to_char` in the `toISOString()` format, which the frontend
      // parses.
      expect(recent!.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
      expect(Number.isNaN(Date.parse(recent!.createdAt))).toBe(false);
    });

    it("excludes automated traffic from analytics", async () => {
      const nick = trackNickname(shortId("bot"));
      const sessionToken = await stores.sessions.create("hard", "Cosmos DB Flood", "automated");
      tracked.sessionTokens.push(sessionToken);

      await stores.metrics.recordGameplay({
        sessionToken,
        platform: "aro-hcp",
        nickname: nick,
        difficulty: "hard",
        scenarioTitle: "Cosmos DB Flood",
        lifecycleState: "completed",
        trafficSource: "automated",
        completed: true,
      });

      const analytics = await stores.metrics.getGameplayAnalytics();
      expect(analytics.recentSessions.some((row) => row.nickname === nick)).toBe(false);
    });
  });

  describe.skipIf(skip)(`${backendName} migration idempotency (real SQL)`, () => {
    it("the migration runner is safe to call multiple times", async () => {
      await expect(driver.runMigrations()).resolves.not.toThrow();
      await expect(driver.runMigrations()).resolves.not.toThrow();
    });
  });
}
