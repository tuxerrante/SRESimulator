"use client";

import { useCallback } from "react";
import { useGameStore } from "@/stores/gameStore";
import { parseJsonObject } from "@/lib/api-client";
import { buildTelemetryHeaders } from "@/lib/telemetry/request-context";
import { captureFrontendError } from "@/lib/telemetry/capture";
import {
  ACTOR_REF_HEADER,
  GAME_SESSION_REF_HEADER,
  REQUEST_ID_HEADER,
} from "@shared/telemetry/constants";
import type { CompatibleCommandType } from "@shared/types/platform";
import type { TerminalEntry, TerminalWatch } from "@shared/types/terminal";
import { chargedCommands, isKnownRead } from "@/lib/commandCount";
import {
  commandMutatesState,
  MAX_MUTATION_COMMAND_CHARS,
  MAX_REPORTED_MUTATIONS,
} from "@shared/clusterStateMutation";

const MAX_COMMAND_HISTORY = 24;
const MAX_ENTRY_OUTPUT_CHARS = 800;
const READING_PHASE_PENALTY = "Ran commands during Reading phase";
const COMMAND_TIMEOUT_ERROR_MESSAGE =
  "Error: Command request timed out (504). Please try running the command again.";

/** Statuses the command route answers before running the command, so nothing changed. */
const REFUSED_STATUSES = new Set([400, 403, 409, 429]);

/** The watch schedule of a rendered `get -w`, or undefined when the answer has none. */
function parseWatch(raw: unknown): TerminalWatch | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const { events, durationMs } = raw as { events?: unknown; durationMs?: unknown };
  if (!Array.isArray(events) || typeof durationMs !== "number") return undefined;
  const valid = events.filter(
    (event): event is { afterMs: number; line: string } =>
      typeof event?.afterMs === "number" && typeof event?.line === "string",
  );
  return { events: valid, durationMs };
}

/**
 * Whether an entry may have changed cluster state. A rendered answer that failed
 * (NotFound) and a refused request changed nothing; for a model answer, or none,
 * an error does not prove that, so the command counts and the backend hands the
 * session to the model.
 */
function changedState(entry: TerminalEntry): boolean {
  return (
    commandMutatesState(entry.command) &&
    entry.mode !== "refused" &&
    (entry.exitCode === 0 || entry.mode !== "scenario-state")
  );
}

/**
 * How long after a state change a read may still see the cluster move on its
 * own. Covers the machine lifecycle in backend/src/lib/openshift-machine-lifecycle.ts,
 * whose last phase change lands at most 180 s after the latest deletion (a
 * replacement deleted before it joined hands its predecessor's handover on).
 */
const STATE_SETTLE_MS = 5 * 60_000;

/**
 * The model's earlier answer to the same read, when only known reads (or
 * refused requests) ran since and no state change is recent enough for the
 * cluster to still be moving: the model writes new text on every call, so a
 * repeated read would otherwise contradict the first one.
 */
function previousModelAnswer(
  entries: readonly TerminalEntry[],
  command: string,
  type: CompatibleCommandType,
  now: number,
): TerminalEntry | null {
  if (!isKnownRead(command, type)) return null;
  if (entries.some((entry) => changedState(entry) && now - entry.timestamp < STATE_SETTLE_MS)) {
    return null;
  }
  for (let at = entries.length - 1; at >= 0; at--) {
    const entry = entries[at];
    if (entry.command.trim() === command && entry.type === type) {
      const modelAnswer = entry.mode === undefined || entry.mode === "replay";
      return modelAnswer && entry.exitCode === 0 ? entry : null;
    }
    if (entry.mode !== "refused" && !isKnownRead(entry.command, entry.type)) return null;
  }
  return null;
}

function isGatewayTimeout(status: number | null, message: string): boolean {
  return status === 504 || /\b504\b|gateway timeout/i.test(message);
}

export function useCommand() {
  const { scenario, addTerminalEntry, addScoringEvent, recalculateScore, setExecuting } =
    useGameStore();

  const executeCommand = useCallback(
    async (command: string, type: CompatibleCommandType) => {
      if (useGameStore.getState().isExecuting) return;
      const state = useGameStore.getState();
      const activeSessionToken = state.sessionToken;

      if (!activeSessionToken) {
        addTerminalEntry({
          id: crypto.randomUUID(),
          command,
          output: "Error: Start a scenario before running commands",
          timestamp: Date.now(),
          exitCode: 1,
          type,
        });
        return;
      }

      setExecuting(true);

      // Scoring checks before execution
      // Penalize running commands without checking dashboard first
      if (!state.checkedDashboard && state.commandCount === 0) {
        addScoringEvent({
          type: "penalty",
          dimension: "safety",
          points: 5,
          reason: "Ran commands without checking dashboard first",
          timestamp: Date.now(),
        });
      }

      // Penalize running commands during reading phase, once per game: the
      // player is not told to change phase, so each further command is the
      // same mistake.
      if (
        state.currentPhase === "reading" &&
        !state.scoringEvents.some((event) => event.reason === READING_PHASE_PENALTY)
      ) {
        addScoringEvent({
          type: "penalty",
          dimension: "documentation",
          points: 3,
          reason: READING_PHASE_PENALTY,
          timestamp: Date.now(),
        });
      }

      let telemetryHeaders: Record<string, string> = {};
      const buildCommandTelemetryContext = () => ({
        feature: "command",
        phase: state.currentPhase,
        difficulty: scenario?.difficulty,
        platform: scenario?.platform,
        requestId: telemetryHeaders[REQUEST_ID_HEADER],
        actorRef: telemetryHeaders[ACTOR_REF_HEADER],
        gameSessionRef: telemetryHeaders[GAME_SESSION_REF_HEADER],
      });

      const recordEntry = (entry: TerminalEntry) => {
        const before = chargedCommands(useGameStore.getState().terminalEntries);
        addTerminalEntry(entry);

        // Progressive efficiency penalty for excessive commands, once per
        // charged command, so the same count is never penalized twice.
        const charged = chargedCommands(useGameStore.getState().terminalEntries);
        if (charged > before && charged > 5 && charged % 3 === 0) {
          addScoringEvent({
            type: "penalty",
            dimension: "efficiency",
            points: 2,
            reason: `High command count (${charged} commands)`,
            timestamp: Date.now(),
          });
        }

        recalculateScore();
      };

      try {
        const entries = useGameStore.getState().terminalEntries;
        const previous = previousModelAnswer(entries, command.trim(), type, Date.now());
        if (previous) {
          recordEntry({
            id: crypto.randomUUID(),
            command,
            output: previous.output,
            timestamp: Date.now(),
            exitCode: 0,
            type,
            mode: "replay",
          });
          return;
        }
        const commandHistory = entries.slice(-MAX_COMMAND_HISTORY).map((e) => ({
          command: e.command,
          output: e.output.length > MAX_ENTRY_OUTPUT_CHARS
            ? e.output.slice(0, MAX_ENTRY_OUTPUT_CHARS) + "\n...(truncated)"
            : e.output,
          type: e.type,
        }));
        const mutations = entries
          .filter(changedState)
          .map((e) => ({
            command: e.command.slice(0, MAX_MUTATION_COMMAND_CHARS + 1),
            at: e.timestamp,
            rendered: e.mode === "scenario-state",
          }));
        telemetryHeaders = await buildTelemetryHeaders(activeSessionToken);

        const response = await fetch("/api/command", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...telemetryHeaders,
          },
          body: JSON.stringify({
            sessionToken: activeSessionToken,
            command,
            type,
            scenario,
            commandHistory,
            // The history above is a window; these cover the whole session.
            stateMutated: mutations.length > 0,
            mutations: mutations.length <= MAX_REPORTED_MUTATIONS ? mutations : undefined,
            clientTime: Date.now(),
          }),
        });

        const raw = await response.text();
        let data: Record<string, unknown>;
        try {
          data = parseJsonObject(raw);
        } catch {
          data = {
            error: isGatewayTimeout(response.status, raw)
              ? COMMAND_TIMEOUT_ERROR_MESSAGE
              : `Server error (${response.status})`,
            exitCode: 1,
          };
        }

        if (!response.ok) {
          if (
            typeof data.error === "string" &&
            isGatewayTimeout(response.status, data.error)
          ) {
            data.error = COMMAND_TIMEOUT_ERROR_MESSAGE;
          }
          captureFrontendError(
            new Error(`Command proxy request failed (${response.status})`),
            buildCommandTelemetryContext(),
          );
        }
        if (data.mode === "degraded") {
          captureFrontendError(
            new Error(
              `Command simulation degraded (${String(data.degradedReason || "unknown")})`,
            ),
            buildCommandTelemetryContext(),
          );
        }

        const entry: TerminalEntry = {
          id: crypto.randomUUID(),
          command,
          output: String(data.output || data.error || "No output"),
          timestamp: Date.now(),
          exitCode: typeof data.exitCode === "number" ? data.exitCode : (data.error ? 1 : 0),
          type,
          mode: REFUSED_STATUSES.has(response.status)
            ? "refused"
            : typeof data.mode === "string"
              ? data.mode
              : undefined,
          watch: parseWatch(data.watch),
        };

        recordEntry(entry);

        // The session has spent its AI turns: the output above is the
        // backend's closing message, and the game ends as on [RESOLVED].
        if (data.sessionLimitReached === true) {
          useGameStore.getState().endGame();
        }
      } catch (error) {
        captureFrontendError(error, buildCommandTelemetryContext());
        const errorMessage = error instanceof Error ? error.message : String(error ?? "");
        const output =
          isGatewayTimeout(null, errorMessage)
            ? COMMAND_TIMEOUT_ERROR_MESSAGE
            : "Error: Failed to simulate command execution";
        recordEntry({
          id: crypto.randomUUID(),
          command,
          output,
          timestamp: Date.now(),
          exitCode: 1,
          type,
        });
      } finally {
        setExecuting(false);
      }
    },
    [scenario, addTerminalEntry, addScoringEvent, recalculateScore, setExecuting]
  );

  return { executeCommand };
}
