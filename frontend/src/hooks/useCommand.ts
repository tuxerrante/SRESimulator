"use client";

import { useCallback } from "react";
import { useGameStore } from "@/stores/gameStore";
import { CONNECTION_LOST_MESSAGE, parseJsonObject } from "@/lib/api-client";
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
import { isMentorsIdea } from "@/lib/commandOrigin";
import { NO_DASHBOARD_PENALTY } from "@/lib/resolutionBonus";
import { buildTerminalContext, lastChangeAt, outsideChanges } from "@/lib/terminalContext";
import { MAX_COMMAND_ENTRY_OUTPUT_CHARS } from "@shared/terminalHistory";
import { MAX_OUTSIDE_CHANGES } from "@shared/types/turn-feedback";

const READING_PHASE_PENALTY = "Ran commands during Reading phase";
const COMMAND_TIMEOUT_ERROR_MESSAGE =
  "Error: Command request timed out (504). Please try running the command again.";

/** Statuses the command route answers before running the command, so nothing changed. */
const REFUSED_STATUSES = new Set([400, 403, 409, 429, 503]);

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
 * How long after a state change a read may still see the cluster move on its
 * own. Covers the machine lifecycle in backend/src/lib/openshift-machine-lifecycle.ts,
 * whose last phase change lands at most 180 s after the latest deletion (a
 * replacement deleted before it joined hands its predecessor's handover on).
 */
const STATE_SETTLE_MS = 5 * 60_000;

/**
 * The model's earlier answer to the same read, when only known reads (or
 * refused requests) ran since. An answer given before the last change, or
 * while the cluster was still moving after it, is not repeated, or a pod that was starting would never become Ready. The model
 * writes new text on every call, so a repeated read would otherwise
 * contradict the first one.
 */
function previousModelAnswer(
  entries: readonly TerminalEntry[],
  command: string,
  type: CompatibleCommandType,
  changedAt: number,
): TerminalEntry | null {
  if (!isKnownRead(command, type)) return null;
  for (let at = entries.length - 1; at >= 0; at--) {
    const entry = entries[at];
    if (entry.command.trim() === command && entry.type === type) {
      const modelAnswer = entry.mode === undefined || entry.mode === "replay";
      const current = !changedAt || entry.timestamp >= changedAt + STATE_SETTLE_MS;
      return modelAnswer && current && entry.exitCode === 0 ? entry : null;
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

      /** The charged commands that were the player's own idea: the mentor's cost no points. */
      const ownCommands = () => {
        const { terminalEntries, messages } = useGameStore.getState();
        return chargedCommands(
          terminalEntries.filter((entry) => !isMentorsIdea(messages, entry.command, entry.type)),
        );
      };

      const ownBefore = ownCommands();

      /** The mistakes of running a command too early, judged on the game as it was before the request. */
      const penalizeOrder = () => {
        // Penalize the player's first command when the Dashboard was not checked
        if (!state.checkedDashboard && ownBefore === 0) {
          addScoringEvent({
            type: "penalty",
            dimension: "safety",
            points: 5,
            reason: NO_DASHBOARD_PENALTY,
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
      };

      // The player can leave by the arrow and start another game before this
      // command ends: its result must not reach the new game.
      const gameChanged = () => useGameStore.getState().sessionToken !== activeSessionToken;

      const recordEntry = (entry: TerminalEntry) => {
        if (gameChanged()) return;
        const before = ownCommands();
        addTerminalEntry(entry);
        // A refused command never ran, so it costs nothing.
        if (entry.mode !== "refused" && !isMentorsIdea(state.messages, entry.command, entry.type)) {
          penalizeOrder();
        }

        // Progressive efficiency penalty for excessive commands, once per
        // charged command, so the same count is never penalized twice.
        const charged = ownCommands();
        if (charged > before && charged > 5 && charged % 3 === 0) {
          addScoringEvent({
            type: "penalty",
            dimension: "efficiency",
            points: 2,
            reason: `More than 5 commands of your own (${charged} so far)`,
            timestamp: Date.now(),
          });
        }

        recalculateScore();
      };

      try {
        const entries = useGameStore.getState().terminalEntries;
        const changedAt = lastChangeAt(entries, state.messages);
        const previous = previousModelAnswer(entries, command.trim(), type, changedAt);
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
            ...buildTerminalContext(entries, state.messages, MAX_COMMAND_ENTRY_OUTPUT_CHARS),
            outsideChanges: outsideChanges(state.messages).slice(-MAX_OUTSIDE_CHANGES).map(({ text }) => text),
            clusterChanged: changedAt > 0,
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

        // The session's AI turns or the shared AI budget are spent: the output
        // above is the backend's closing message, and the game ends as on [RESOLVED].
        if (data.sessionLimitReached === true && !gameChanged()) {
          useGameStore.getState().endGame(true);
        }
      } catch (error) {
        captureFrontendError(error, buildCommandTelemetryContext());
        // fetch reports a lost connection as a TypeError, also when a reload
        // cuts the command. No output came back, so it counts as never run.
        const connectionLost = error instanceof TypeError;
        const errorMessage = error instanceof Error ? error.message : String(error ?? "");
        const output = connectionLost
          ? `Error: ${CONNECTION_LOST_MESSAGE}`
          : isGatewayTimeout(null, errorMessage)
            ? COMMAND_TIMEOUT_ERROR_MESSAGE
            : "Error: Failed to simulate command execution";
        recordEntry({
          id: crypto.randomUUID(),
          command,
          output,
          timestamp: Date.now(),
          exitCode: 1,
          type,
          mode: connectionLost ? "refused" : undefined,
        });
      } finally {
        if (!gameChanged()) setExecuting(false);
      }
    },
    [scenario, addTerminalEntry, addScoringEvent, recalculateScore, setExecuting]
  );

  return { executeCommand };
}
