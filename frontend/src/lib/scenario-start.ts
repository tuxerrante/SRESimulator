import type { PlayerScenario } from "@shared/types/game";
import {
  ACTOR_REF_HEADER,
  GAME_SESSION_REF_HEADER,
  REQUEST_ID_HEADER,
} from "@shared/telemetry/constants";
import { fetchJsonObject } from "@/lib/api-client";
import { loadRecentScenarioTitles } from "@/lib/recent-scenarios";
import {
  buildScenarioRequestBody,
  type BuildScenarioRequestBodyInput,
} from "@/lib/auth/scenario-request";
import { buildTelemetryHeaders } from "@/lib/telemetry/request-context";
import { captureFrontendError } from "@/lib/telemetry/capture";

export interface StartedScenario {
  scenario: PlayerScenario;
  sessionToken: string;
  /** Set when generation failed and the game is a ready-made catalog scenario. */
  mode?: "degraded";
}

/**
 * Asks POST /api/scenario for a new game, sending the player's recent titles
 * so it is not one they just played. A failure is reported to telemetry and
 * rethrown, so the caller only has to show its message.
 */
export async function requestScenario(
  input: BuildScenarioRequestBodyInput,
  currentSessionToken: string | null,
): Promise<StartedScenario> {
  let telemetryHeaders: Record<string, string> = {};
  try {
    telemetryHeaders = await buildTelemetryHeaders(currentSessionToken);
    const parsed = await fetchJsonObject(
      "/api/scenario",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...telemetryHeaders,
        },
        body: JSON.stringify(
          buildScenarioRequestBody({ recentTitles: loadRecentScenarioTitles(), ...input }),
        ),
      },
      "Failed to generate scenario",
    );
    return parsed as unknown as StartedScenario;
  } catch (err) {
    captureFrontendError(err, {
      feature: "scenario",
      difficulty: input.difficulty,
      requestId: telemetryHeaders[REQUEST_ID_HEADER],
      actorRef: telemetryHeaders[ACTOR_REF_HEADER],
      gameSessionRef: telemetryHeaders[GAME_SESSION_REF_HEADER],
    });
    throw err;
  }
}
