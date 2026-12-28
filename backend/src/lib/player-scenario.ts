import { createHash } from "node:crypto";
import type { PlayerScenario, Scenario } from "../../../shared/types/game";

/** Real ids name the cause (`...-master-node-deleted`), so the player gets a hash. */
export function toPlayerScenarioId(scenarioId: string): string {
  return `scn-${createHash("sha256").update(scenarioId).digest("hex").slice(0, 16)}`;
}

/** The only form of a scenario that may be sent to a browser: no `description`. */
export function toPlayerScenario(scenario: Scenario): PlayerScenario {
  return {
    id: toPlayerScenarioId(scenario.id),
    platform: scenario.platform,
    title: scenario.title,
    difficulty: scenario.difficulty,
    incidentTicket: scenario.incidentTicket,
    clusterContext: scenario.clusterContext,
    platformContext: scenario.platformContext,
  };
}
