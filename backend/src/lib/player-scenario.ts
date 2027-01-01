import { createHash, createHmac } from "node:crypto";
import type { PlayerScenario, Scenario } from "../../../shared/types/game";

/**
 * Real ids name the cause (`...-master-node-deleted`), so the player gets a
 * hash, with a secret: without one, it can be found by guessing words.
 */
export function toPlayerScenarioId(scenarioId: string): string {
  const secret = process.env.ANTI_ABUSE_HMAC_SECRET ?? "";
  return `scn-${createHmac("sha256", secret).update(`scenario-id:${scenarioId}`).digest("hex").slice(0, 16)}`;
}

/** The id that v0.11.7 and older gave to games that may still be open. */
export function toOldPlayerScenarioId(scenarioId: string): string {
  return `scn-${createHash("sha256").update(scenarioId).digest("hex").slice(0, 16)}`;
}

/** The only form of a scenario that may be sent to a browser: no `description`, and no hint at the suspect. */
export function toPlayerScenario(scenario: Scenario): PlayerScenario {
  const platformContext = scenario.platformContext && { ...scenario.platformContext };
  delete platformContext?.clusterOperatorHints;
  delete platformContext?.controlPlaneBoundaryNotes;
  delete platformContext?.addonContext;
  return {
    id: toPlayerScenarioId(scenario.id),
    platform: scenario.platform,
    title: scenario.title,
    difficulty: scenario.difficulty,
    incidentTicket: scenario.incidentTicket,
    clusterContext: scenario.clusterContext,
    platformContext,
  };
}
