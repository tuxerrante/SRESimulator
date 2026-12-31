import type { InvestigationPhase } from "./chat";
import type { ScoringEvent } from "./scoring";

/**
 * The Dungeon Master's verdict on one reply: the phase it leaves the player
 * in, what it scored and whether the scenario is resolved.
 *
 * It reaches the player two ways. A provider with tool calling returns it as
 * the arguments of a `turn_feedback` call, separate from the reply text; a
 * provider without one (and every transcript written before the tool existed)
 * carries it as inline `[PHASE:...]`, `[SCORE:...]` and `[RESOLVED]` markers.
 * `resolveTurnFeedback` picks one source per reply, so a reply that carries
 * both is scored once.
 */
export const TURN_FEEDBACK_TOOL_NAME = "turn_feedback";

export const TURN_SCORE_DIMENSIONS = [
  "efficiency",
  "safety",
  "documentation",
  "accuracy",
] as const;
export type TurnScoreDimension = (typeof TURN_SCORE_DIMENSIONS)[number];

const PHASES: readonly InvestigationPhase[] = [
  "reading",
  "context",
  "facts",
  "theory",
  "action",
];

/** The prompt's scale: -5 (skipped to a fix) to +5 (correct resolution). */
export const TURN_SCORE_MAX_POINTS = 5;
export const TURN_SCORE_MAX_ENTRIES = 2;
const MAX_REASON_LENGTH = 160;

export interface TurnScore {
  dimension: TurnScoreDimension;
  /** Signed, non-zero, at most TURN_SCORE_MAX_POINTS in magnitude. */
  points: number;
  reason: string;
}

export interface TurnFeedback {
  phase?: InvestigationPhase;
  scores: TurnScore[];
  resolved: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sanitizeScore(value: unknown): TurnScore | null {
  if (!isRecord(value)) return null;
  const { dimension, points, reason } = value;
  if (
    typeof dimension !== "string" ||
    !TURN_SCORE_DIMENSIONS.includes(dimension as TurnScoreDimension)
  ) {
    return null;
  }
  if (
    typeof points !== "number" ||
    !Number.isInteger(points) ||
    points === 0 ||
    Math.abs(points) > TURN_SCORE_MAX_POINTS
  ) {
    return null;
  }
  if (typeof reason !== "string" || reason.trim() === "") return null;
  return {
    dimension: dimension as TurnScoreDimension,
    points,
    reason: reason.trim().slice(0, MAX_REASON_LENGTH),
  };
}

/**
 * Validates turn feedback from an untrusted source: tool-call arguments the
 * model wrote, an SSE frame, or chat history a client sent back.
 *
 * Nothing is repaired into a score. A score with an unknown dimension, a
 * fractional, zero or out-of-range value, or no reason is dropped; more than
 * TURN_SCORE_MAX_ENTRIES scores drops them all, since there is no telling
 * which ones the model meant. An unknown phase is left out rather than
 * guessed. Returns null when the value is not feedback at all, or carries
 * neither a valid phase nor a valid score.
 */
export function sanitizeTurnFeedback(value: unknown): TurnFeedback | null {
  if (!isRecord(value)) return null;
  const phase = typeof value.phase === "string" && PHASES.includes(value.phase as InvestigationPhase)
    ? value.phase as InvestigationPhase
    : undefined;
  // Keys in schema order: a verdict replayed into history reads like a call.
  const feedback: TurnFeedback = {
    ...(phase ? { phase } : {}),
    scores: [],
    resolved: value.resolved === true,
  };
  if (Array.isArray(value.scores) && value.scores.length <= TURN_SCORE_MAX_ENTRIES) {
    for (const raw of value.scores) {
      const score = sanitizeScore(raw);
      if (score) feedback.scores.push(score);
    }
  }
  // Nothing usable, such as `{}` or a misspelled call, is no feedback at all:
  // the route and the client keep the first non-null feedback of a reply, so
  // an empty one would shut out a valid call behind it.
  if (!feedback.phase && feedback.scores.length === 0) return null;
  return feedback;
}

/** Parses and validates the JSON arguments string of a `turn_feedback` call. */
export function parseTurnFeedbackArguments(raw: string): TurnFeedback | null {
  try {
    return sanitizeTurnFeedback(JSON.parse(raw));
  } catch {
    return null;
  }
}

/** The inline marker format: `[SCORE:dimension:+/-points:reason]`. */
const INLINE_SCORE = /\[SCORE:(\w+):([+-]\d+):([^\]]+)\]/g;
const INLINE_PHASE = /\[PHASE:(\w+)\]/;

/** The first valid inline `[PHASE:...]` marker; the first one wins. */
export function extractInlinePhase(content: string): InvestigationPhase | null {
  const phase = content.match(INLINE_PHASE)?.[1] as InvestigationPhase | undefined;
  return phase && PHASES.includes(phase) ? phase : null;
}

/**
 * Inline `[SCORE:...]` markers with a known dimension. Unlike tool scores,
 * their points are not range-checked: that is how inline markers have always
 * been read, and the leaderboard caps each dimension anyway.
 */
export function extractInlineScores(content: string): TurnScore[] {
  const scores: TurnScore[] = [];
  for (const match of content.matchAll(INLINE_SCORE)) {
    const dimension = match[1] as TurnScoreDimension;
    if (!TURN_SCORE_DIMENSIONS.includes(dimension)) continue;
    scores.push({ dimension, points: Number.parseInt(match[2], 10), reason: match[3] });
  }
  return scores;
}

/** The most outside changes the client reports with a command, the newest, and the longest text of one. */
export const MAX_OUTSIDE_CHANGES = 10;
export const MAX_OUTSIDE_CHANGE_CHARS = 300;

/**
 * Inline `[CHANGED:...]` markers: a change that someone outside the Terminal
 * made, as the mentor tells it (another team, the customer, a merge in Git).
 * The Terminal sees only its own commands, so without this it would keep
 * showing the fault. The text may name a field path with an index
 * (`rules[0].host`).
 */
export const INLINE_CHANGED = /\[CHANGED:((?:[^[\]\n]|\[[^[\]\n]*\])+)\]/g;

export function extractOutsideChanges(content: string): string[] {
  return [...content.matchAll(INLINE_CHANGED)]
    .map(([, text]) => text.trim().slice(0, MAX_OUTSIDE_CHANGE_CHARS))
    .filter(Boolean);
}

export function hasInlineResolved(content: string): boolean {
  return content.includes("[RESOLVED]");
}

export interface ResolvedTurnFeedback {
  phase: InvestigationPhase | null;
  scores: TurnScore[];
  resolved: boolean;
  /** Where the scores came from, for telemetry and the eval. */
  scoreSource: "tool" | "inline" | "none";
}

/**
 * The single verdict for one reply. Scores come from the tool call when it
 * carried any valid score, otherwise from the inline markers, never from
 * both: a model that writes markers and also calls the tool is scored once.
 * Phase and resolution fall back field by field, since repeating them is
 * harmless.
 */
export function resolveTurnFeedback(
  content: string,
  toolFeedback: TurnFeedback | null | undefined,
): ResolvedTurnFeedback {
  const inlineScores = extractInlineScores(content);
  const toolScores = toolFeedback?.scores ?? [];
  const scoreSource = toolScores.length > 0
    ? "tool"
    : inlineScores.length > 0
      ? "inline"
      : "none";
  return {
    phase: toolFeedback?.phase ?? extractInlinePhase(content),
    scores: scoreSource === "tool" ? toolScores : inlineScores,
    resolved: toolFeedback?.resolved === true || hasInlineResolved(content),
    scoreSource,
  };
}

export function toScoringEvent(score: TurnScore, timestamp: number): ScoringEvent {
  return {
    type: score.points >= 0 ? "bonus" : "penalty",
    dimension: score.dimension,
    points: Math.abs(score.points),
    reason: score.reason,
    timestamp,
  };
}
