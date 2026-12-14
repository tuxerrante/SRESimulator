export interface Score {
  efficiency: number;
  safety: number;
  documentation: number;
  accuracy: number;
  total: number;
}

export const SCORE_DIMENSIONS = [
  "efficiency",
  "safety",
  "documentation",
  "accuracy",
] as const;

export type ScoreDimension = (typeof SCORE_DIMENSIONS)[number];

export interface ScoringEvent {
  type: "bonus" | "penalty";
  dimension: ScoreDimension;
  points: number;
  reason: string;
  timestamp: number;
}

export const MAX_SCORE_PER_DIMENSION = 25;
export const MAX_TOTAL_SCORE = 100;

/**
 * The most scoring events one game may record and submit.
 *
 * A game is bounded by the per-session AI turn cap (80 turns on Hard by
 * default). The prompt asks for at most 2 score markers per chat turn and a
 * command adds at most 2 built-in events, so a full Hard game that follows
 * the prompt records about 160. The bound and `MAX_SCORING_REASON_BYTES`
 * keep a full completion payload under the 64 KiB `/api/gameplay` body
 * limit, which is also the browser's `sendBeacon`/`keepalive` budget.
 */
export const MAX_SCORING_EVENTS = 200;

/**
 * Points of a single event. A larger value has the same effect as this one,
 * because every dimension is clamped to `[0, MAX_SCORE_PER_DIMENSION]`.
 */
export const MAX_SCORING_EVENT_POINTS = MAX_SCORE_PER_DIMENSION;

/**
 * Reason text is display-only. The Dungeon Master writes 20-140 characters
 * of English. The bound is in bytes of the reason as it travels, JSON-escaped
 * and UTF-8 encoded, so non-Latin text or escapes cannot push a full payload
 * past the body limit. The client shortens anything longer before recording
 * it.
 */
export const MAX_SCORING_REASON_BYTES = 160;

export function scoreToGrade(totalScore: number): string {
  if (totalScore >= 90) return "A";
  if (totalScore >= 80) return "B";
  if (totalScore >= 70) return "C";
  if (totalScore >= 60) return "D";
  return "F";
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export function isScoreDimension(value: unknown): value is ScoreDimension {
  return typeof value === "string" && SCORE_DIMENSIONS.includes(value as ScoreDimension);
}

/**
 * The score of a game, replayed event by event in order. The client overlay
 * and the server leaderboard both call this, so they cannot disagree.
 *
 * Entries that are not a bonus or penalty with a known dimension and
 * non-negative integer points are skipped, so stored telemetry written before
 * ingest validation existed still scores as it did. Points are whole numbers
 * by design and every score column is INTEGER, so a fraction is skipped, not
 * rounded.
 */
export function computeScore(events: readonly unknown[]): Score {
  const score: Score = {
    efficiency: 0,
    safety: 0,
    documentation: 0,
    accuracy: 0,
    total: 0,
  };

  for (const event of events) {
    if (!isRecord(event)) continue;
    const { type, dimension, points } = event;
    if (
      (type !== "bonus" && type !== "penalty") ||
      !isScoreDimension(dimension) ||
      typeof points !== "number" ||
      !Number.isInteger(points) ||
      points < 0
    ) {
      continue;
    }
    const delta = type === "bonus" ? points : -points;
    score[dimension] = Math.max(
      0,
      Math.min(MAX_SCORE_PER_DIMENSION, score[dimension] + delta),
    );
  }

  score.total =
    score.efficiency + score.safety + score.documentation + score.accuracy;
  return score;
}

/** UTF-8 bytes of one code point once JSON-escaped. */
function codePointBytes(char: string): number {
  const escaped = JSON.stringify(char).slice(1, -1);
  if (escaped !== char) return escaped.length; // escape sequences are ASCII
  const codePoint = char.codePointAt(0) ?? 0;
  if (codePoint < 0x80) return 1;
  if (codePoint < 0x800) return 2;
  return codePoint < 0x10000 ? 3 : 4;
}

/** UTF-8 bytes of a string inside a JSON payload, quotes excluded. */
export function encodedBytes(text: string): number {
  let bytes = 0;
  for (const char of text) bytes += codePointBytes(char);
  return bytes;
}

/**
 * The longest prefix of `text` within `maxBytes` encoded bytes. Cuts on a
 * code-point boundary: half a surrogate pair is invalid JSONB.
 */
export function truncateToEncodedBytes(text: string, maxBytes: number): string {
  let bytes = 0;
  let end = 0;
  for (const char of text) {
    bytes += codePointBytes(char);
    if (bytes > maxBytes) return text.slice(0, end);
    end += char.length;
  }
  return text;
}

/**
 * Brings a client-produced event inside the ingest bounds without changing
 * what it scores: points above the per-dimension cap are lowered to it, which
 * the clamp in `computeScore` makes equivalent, and an over-long reason is
 * shortened. Returns null for an event that cannot score at all.
 */
export function normalizeScoringEvent(event: ScoringEvent): ScoringEvent | null {
  if (
    (event.type !== "bonus" && event.type !== "penalty") ||
    !isScoreDimension(event.dimension) ||
    !Number.isInteger(event.points) ||
    event.points < 0 ||
    !Number.isFinite(event.timestamp)
  ) {
    return null;
  }
  return {
    type: event.type,
    dimension: event.dimension,
    points: Math.min(event.points, MAX_SCORING_EVENT_POINTS),
    reason: truncateToEncodedBytes(event.reason, MAX_SCORING_REASON_BYTES),
    timestamp: event.timestamp,
  };
}

export interface TelemetryFieldError {
  path: string;
  code: "too_many" | "invalid";
  message: string;
}

export type ScoringEventsValidation =
  | { ok: true; events: ScoringEvent[] }
  | { ok: false; error: TelemetryFieldError };

function invalid(path: string, message: string): ScoringEventsValidation {
  return { ok: false, error: { path, code: "invalid", message } };
}

/**
 * Strict ingest check for a submitted event list: the server rejects what
 * fails it instead of truncating, and the client runs it before sending.
 * Returns the events rebuilt with only the known fields.
 */
export function validateScoringEvents(value: unknown): ScoringEventsValidation {
  if (!Array.isArray(value)) {
    return invalid("scoringEvents", "scoringEvents must be an array");
  }
  if (value.length > MAX_SCORING_EVENTS) {
    return {
      ok: false,
      error: {
        path: "scoringEvents",
        code: "too_many",
        message: `scoringEvents must have at most ${MAX_SCORING_EVENTS} entries`,
      },
    };
  }

  const events: ScoringEvent[] = [];
  for (const [index, raw] of value.entries()) {
    const path = `scoringEvents[${index}]`;
    if (!isRecord(raw)) {
      return invalid(path, "scoring event must be an object");
    }
    const { type, dimension, points, reason, timestamp } = raw;
    if (type !== "bonus" && type !== "penalty") {
      return invalid(`${path}.type`, "type must be bonus or penalty");
    }
    if (!isScoreDimension(dimension)) {
      return invalid(`${path}.dimension`, `dimension must be one of ${SCORE_DIMENSIONS.join(", ")}`);
    }
    if (
      typeof points !== "number" ||
      !Number.isInteger(points) ||
      points < 0 ||
      points > MAX_SCORING_EVENT_POINTS
    ) {
      return invalid(
        `${path}.points`,
        `points must be an integer from 0 to ${MAX_SCORING_EVENT_POINTS}`,
      );
    }
    if (typeof reason !== "string" || encodedBytes(reason) > MAX_SCORING_REASON_BYTES) {
      return invalid(
        `${path}.reason`,
        `reason must be a string of at most ${MAX_SCORING_REASON_BYTES} bytes`,
      );
    }
    if (typeof timestamp !== "number" || !Number.isFinite(timestamp)) {
      return invalid(`${path}.timestamp`, "timestamp must be a number");
    }
    events.push({ type, dimension, points, reason, timestamp });
  }

  return { ok: true, events };
}
