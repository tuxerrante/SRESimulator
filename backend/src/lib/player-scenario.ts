import { randomBytes } from "node:crypto";
import type { PlayerScenario, Scenario } from "../../../shared/types/game";

/** The only form of a scenario that may be sent to a browser: no `description`, and no hint at the suspect. */
export function toPlayerScenario(scenario: Scenario): PlayerScenario {
  const platformContext = scenario.platformContext && { ...scenario.platformContext };
  delete platformContext?.clusterOperatorHints;
  delete platformContext?.controlPlaneBoundaryNotes;
  delete platformContext?.addonContext;
  return {
    // The real id names the cause (`...-master-node-deleted`), and a hash of it can be guessed.
    id: `scn-${randomBytes(8).toString("hex")}`,
    platform: scenario.platform,
    title: scenario.title,
    difficulty: scenario.difficulty,
    incidentTicket: scenario.incidentTicket,
    clusterContext: scenario.clusterContext,
    platformContext,
  };
}
