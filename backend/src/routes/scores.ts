import { Router, type Request, type Response } from "express";
import { getLeaderboardStore, getMetricsStore, getSessionStore } from "../lib/storage";
import { isCleanNickname } from "../lib/profanity";
import { captureBackendRouteError } from "../lib/telemetry/capture";
import type { Difficulty } from "../../../shared/types/game";
import {
  DEFAULT_PLATFORM_ID,
  STORED_PLATFORM_IDS,
  isStoredPlatformId,
  type StoredPlatformId,
} from "../../../shared/types/platform";
import type { LeaderboardEntry } from "../../../shared/types/leaderboard";
import { computeScore, scoreToGrade } from "../../../shared/types/scoring";

export const scoresRouter = Router();

const VALID_DIFFICULTIES: Difficulty[] = ["easy", "medium", "hard"];

/** An entry as the public list shows it: the nickname is the only identity. */
function toPublicEntry(entry: LeaderboardEntry): LeaderboardEntry {
  const publicEntry = { ...entry };
  delete publicEntry.githubUserId;
  delete publicEntry.githubLogin;
  delete publicEntry.identityKind;
  delete publicEntry.trafficSource;
  return publicEntry;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

// Read-only views accept the retired id too, so its saved rows stay listable.
function parsePlatformQuery(value: unknown): StoredPlatformId | null {
  return isStoredPlatformId(value) ? value : null;
}

scoresRouter.get("/", async (req: Request, res: Response) => {
  try {
    const difficulty = req.query.difficulty as Difficulty | undefined;
    const requestedPlatform =
      req.query.platform === undefined
        ? undefined
        : parsePlatformQuery(req.query.platform);
    const platform = requestedPlatform ?? DEFAULT_PLATFORM_ID;

    if (difficulty && !VALID_DIFFICULTIES.includes(difficulty)) {
      res.status(400).json({
        error: "Invalid difficulty. Must be easy, medium, or hard.",
      });
      return;
    }
    if (req.query.platform !== undefined && requestedPlatform === null) {
      res.status(400).json({
        error: `Invalid platform. Must be ${STORED_PLATFORM_IDS.join(", ")}.`,
      });
      return;
    }

    const leaderboard = getLeaderboardStore();
    const entries = await leaderboard.getLeaderboard({
      platform,
      ...(difficulty ? { difficulty } : {}),
    });
    const hallOfFame = await leaderboard.getHallOfFame(platform);

    res.json({ entries: entries.map(toPublicEntry), hallOfFame });
  } catch (error) {
    captureBackendRouteError(req, error);
    res.status(500).json({ error: "Failed to fetch leaderboard" });
  }
});

scoresRouter.post("/", async (req: Request, res: Response) => {
  try {
    if (!isRecord(req.body)) {
      res.status(400).json({ error: "Invalid request body" });
      return;
    }

    const { sessionToken, nickname } = req.body;

    if (!sessionToken || typeof sessionToken !== "string") {
      res.status(400).json({ error: "Session token is required" });
      return;
    }

    // The idle timeout ends play, not scoring: a submission needs completion
    // telemetry recorded while the session was live (checked below), so a
    // player who ended the game and then left the score screen open can
    // still submit until the hard TTL.
    const existingSession = await getSessionStore().get(sessionToken, { includeIdle: true });
    if (!existingSession || existingSession.used) {
      res.status(403).json({
        error: "Invalid or already used session token",
      });
      return;
    }
    if (
      existingSession.identityKind === "github" &&
      !existingSession.githubLogin?.trim()
    ) {
      res.status(409).json({ error: "GitHub session identity is incomplete" });
      return;
    }
    const effectiveNickname = existingSession.identityKind === "github"
      ? existingSession.githubLogin
      : nickname;
    const normalizedNickname =
      typeof effectiveNickname === "string" ? effectiveNickname.trim() : "";

    if (!normalizedNickname) {
      res.status(400).json({ error: "Nickname is required" });
      return;
    }
    const maxNicknameLength = existingSession.identityKind === "github" ? 39 : 20;
    if (normalizedNickname.length > maxNicknameLength) {
      res.status(400).json({
        error: `Nickname must be ${maxNicknameLength} characters or less`,
      });
      return;
    }
    if (existingSession.identityKind !== "github") {
      const nicknameCheck = isCleanNickname(normalizedNickname);
      if (!nicknameCheck.clean) {
        res.status(400).json({ error: nicknameCheck.reason });
        return;
      }
    }

    const gameplayRecord = await getMetricsStore().getLatestCompletedBySessionToken(sessionToken);
    if (!gameplayRecord) {
      res.status(409).json({ error: "Completion telemetry is required before submitting a score" });
      return;
    }
    if (
      gameplayRecord.platform &&
      gameplayRecord.platform !== existingSession.platform
    ) {
      res.status(409).json({ error: "Session telemetry mismatch" });
      return;
    }
    if (
      gameplayRecord.difficulty &&
      gameplayRecord.difficulty !== existingSession.difficulty
    ) {
      res.status(409).json({ error: "Session telemetry mismatch" });
      return;
    }
    if (
      gameplayRecord.scenarioTitle &&
      gameplayRecord.scenarioTitle !== existingSession.scenarioTitle
    ) {
      res.status(409).json({ error: "Session telemetry mismatch" });
      return;
    }

    if (!Array.isArray(gameplayRecord.scoringEvents)) {
      res.status(409).json({ error: "Completion telemetry has invalid scoring data" });
      return;
    }
    const score = computeScore(gameplayRecord.scoringEvents);
    const commandCount = Number.isFinite(gameplayRecord.commandCount)
      ? Math.max(0, Math.trunc(gameplayRecord.commandCount ?? 0))
      : (gameplayRecord.commandsExecuted?.length ?? 0);
    const grade = scoreToGrade(score.total);

    const session = await getSessionStore().validateAndConsume(sessionToken, { includeIdle: true });
    if (!session) {
      res.status(403).json({
        error: "Invalid or already used session token",
      });
      return;
    }

    const durationMs = Math.max(0, Date.now() - session.startTime);

    const answerNotSaved = (
      notSavedReason: "anonymous" | "leaderboard_off" | "not_ranked",
      bestScore?: number,
    ) =>
      res.status(200).json({
        saved: false,
        mode: "ephemeral",
        notSavedReason,
        bestScore,
        nickname: normalizedNickname,
        platform: session.platform,
        difficulty: session.difficulty,
        score,
        grade,
        commandCount,
        durationMs,
        scenarioTitle: session.scenarioTitle,
        timestamp: Date.now(),
      });

    if (process.env.PERSISTENT_LEADERBOARD_ENABLED !== "true") {
      answerNotSaved("leaderboard_off");
      return;
    }
    if (
      !session.persistentScoreEligible ||
      session.identityKind !== "github" ||
      !session.githubUserId
    ) {
      answerNotSaved("anonymous");
      return;
    }

    const entry: LeaderboardEntry = {
      id: crypto.randomUUID(),
      nickname: normalizedNickname,
      platform: session.platform,
      difficulty: session.difficulty,
      score,
      grade,
      commandCount,
      durationMs,
      scenarioTitle: session.scenarioTitle,
      identityKind: "github",
      githubUserId: session.githubUserId,
      githubLogin: session.githubLogin ?? undefined,
      trafficSource: session.trafficSource,
      timestamp: Date.now(),
    };

    const leaderboard = getLeaderboardStore();
    await leaderboard.addEntry(entry);
    // The store keeps a player's best score and the top 10, so an accepted
    // entry may be gone already. Automated runs are never listed.
    if (session.trafficSource !== "automated") {
      const kept = await leaderboard.getLeaderboard({
        platform: session.platform,
        difficulty: session.difficulty,
      });
      if (!kept.some(({ id }) => id === entry.id)) {
        const best = kept.find(({ githubUserId }) => githubUserId === entry.githubUserId);
        answerNotSaved("not_ranked", best?.score.total);
        return;
      }
    }
    res.status(201).json({ ...entry, saved: true, mode: "persistent" });
  } catch (error) {
    captureBackendRouteError(req, error);
    res.status(500).json({ error: "Failed to save score" });
  }
});
