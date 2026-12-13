import { getMaintenanceStore, type MaintenanceWindow } from "./storage";

/**
 * Long enough for a normal rollout (helm upgrade, both rollout waits and the
 * public probe); short enough that a deploy that dies before switching the
 * banner off stops alarming players soon after.
 */
export const DEFAULT_MAINTENANCE_MINUTES = 15;
const MAX_MAINTENANCE_MINUTES = 240;
export const MAX_MAINTENANCE_MESSAGE_LENGTH = 200;

/**
 * How long one pod reuses what it read. Every visible tab polls the status
 * every 30 seconds, so without this each poll would be a database query, and
 * on Neon that alone keeps compute from ever suspending while a tab is open.
 */
const STATUS_CACHE_TTL_MS = 15_000;

/** Shape of `GET /api/status` `maintenance`. Public, so nothing beyond the banner. */
export interface MaintenanceStatus {
  active: boolean;
  /** ISO time the banner expires on its own; null when inactive. */
  until: string | null;
  message: string | null;
}

export type MaintenanceCommand =
  | { action: "on"; minutes: number; message: string | null }
  | { action: "off" }
  | { action: "status" };

const MAINTENANCE_USAGE =
  "usage: maintenance on [minutes] [message] | off | status " +
  `(minutes 1-${MAX_MAINTENANCE_MINUTES}, default ${DEFAULT_MAINTENANCE_MINUTES}; ` +
  `message up to ${MAX_MAINTENANCE_MESSAGE_LENGTH} characters)`;

// C0/C1 controls, bidi overrides and line/paragraph separators: the message is
// one line of banner text, and none of these has a reason to be in it.
// eslint-disable-next-line no-control-regex
const DISALLOWED_MESSAGE_CHARS = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u2028-\u202e\u2066-\u2069]/;

function usageError(reason: string): Error {
  return new Error(`${reason}\n${MAINTENANCE_USAGE}`);
}

/**
 * Parses `on [minutes] [message...] | off | status`. An empty message means
 * "use the default copy". Throws with the usage line rather than truncating or
 * clamping, so the operator sees what was refused.
 */
export function parseMaintenanceCommand(args: readonly string[]): MaintenanceCommand {
  const [action, minutesArg, ...messageParts] = args;
  switch (action) {
    case "on": {
      const minutesText = minutesArg?.trim() || String(DEFAULT_MAINTENANCE_MINUTES);
      if (!/^\d+$/.test(minutesText)) {
        throw usageError(`minutes must be a whole number, got '${minutesArg}'`);
      }
      const minutes = Number(minutesText);
      if (minutes < 1 || minutes > MAX_MAINTENANCE_MINUTES) {
        throw usageError(`minutes must be between 1 and ${MAX_MAINTENANCE_MINUTES}, got ${minutes}`);
      }
      const message = messageParts.join(" ").trim();
      if (DISALLOWED_MESSAGE_CHARS.test(message)) {
        throw usageError("message must be a single line of printable text");
      }
      if (message.length > MAX_MAINTENANCE_MESSAGE_LENGTH) {
        throw usageError(`message is longer than ${MAX_MAINTENANCE_MESSAGE_LENGTH} characters`);
      }
      return { action, minutes, message: message || null };
    }
    case "off":
    case "status":
      if (args.length > 1) throw usageError(`'${action}' takes no arguments`);
      return { action };
    default:
      throw usageError(action ? `unknown action '${action}'` : "missing action");
  }
}

export function describeMaintenance(
  window: MaintenanceWindow | null,
  nowMs: number,
): MaintenanceStatus {
  if (!window || !Number.isFinite(window.untilMs) || window.untilMs <= nowMs) {
    return { active: false, until: null, message: null };
  }
  return {
    active: true,
    until: new Date(window.untilMs).toISOString(),
    message: window.message,
  };
}

let cached: { window: MaintenanceWindow | null; readAtMs: number } | null = null;
let inflight: Promise<MaintenanceWindow | null> | null = null;

async function readWindow(nowMs: number): Promise<MaintenanceWindow | null> {
  if (cached && nowMs - cached.readAtMs < STATUS_CACHE_TTL_MS) {
    return cached.window;
  }
  try {
    // Single-flighted: a burst of polls after the cache lapses costs one query.
    inflight ??= getMaintenanceStore()
      .get()
      .then((window) => {
        cached = { window, readAtMs: nowMs };
        return window;
      })
      .finally(() => {
        inflight = null;
      });
    return await inflight;
  } catch (error) {
    // The banner is an explanation, not a feature: a failed read keeps the
    // last answer (the rollout this banner announces is exactly when the
    // database is most likely to blip) and never fails the request. The
    // failure is cached for one TTL too, so a database that is down is not
    // queried again by every poll.
    console.warn("[maintenance] status read failed; serving the last known state", error);
    cached = { window: cached?.window ?? null, readAtMs: nowMs };
    return cached.window;
  }
}

/** The banner state as of `nowMs`, read through a short per-pod cache. */
export async function getMaintenanceStatus(nowMs = Date.now()): Promise<MaintenanceStatus> {
  return describeMaintenance(await readWindow(nowMs), nowMs);
}

export function _resetForTests(): void {
  cached = null;
  inflight = null;
}
