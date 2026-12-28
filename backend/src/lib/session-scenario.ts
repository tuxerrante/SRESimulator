import { toPlayerScenarioId } from "./player-scenario";
import { isScenario, type ClientScenario } from "./scenario-validation";
import type { GameSession } from "./storage/types";
import type { Scenario } from "../../../shared/types/game";

interface ParsedSessionScenario {
  scenario: Scenario | null;
  hasPayload: boolean;
}

type SessionScenarioValidationResult =
  | { ok: true; scenario: Scenario | null }
  | { ok: false; error: string };

function parseSessionScenario(sessionPayload: string | null): ParsedSessionScenario {
  if (!sessionPayload || sessionPayload.trim() === "") {
    return { scenario: null, hasPayload: false };
  }
  try {
    const parsed = JSON.parse(sessionPayload);
    return { scenario: isScenario(parsed) ? parsed : null, hasPayload: true };
  } catch {
    return { scenario: null, hasPayload: true };
  }
}

/** The client may hold the opaque player id or, in an older tab, the real one. */
function matchesScenarioId(clientId: string, scenarioId: string): boolean {
  return clientId === scenarioId || clientId === toPlayerScenarioId(scenarioId);
}

/**
 * Checks the client's scenario against the session and returns the full one.
 * The stored payload always wins; the client's copy is used only by sessions
 * that have none.
 */
export function validateSessionScenario(
  session: Pick<GameSession, "platform" | "scenarioPayload" | "scenarioTitle" | "difficulty" | "scenarioId">,
  rawScenario: ClientScenario | null,
): SessionScenarioValidationResult {
  const parsedSessionScenario = parseSessionScenario(session.scenarioPayload);
  const storedScenario = parsedSessionScenario.scenario;

  if (parsedSessionScenario.hasPayload && !storedScenario) {
    return { ok: false, error: "Session scenario context is unavailable" };
  }

  if (storedScenario) {
    if (
      storedScenario.platform !== session.platform ||
      storedScenario.title !== session.scenarioTitle ||
      storedScenario.difficulty !== session.difficulty ||
      (session.scenarioId && storedScenario.id !== session.scenarioId)
    ) {
      return { ok: false, error: "Scenario does not match the active session" };
    }
    if (
      rawScenario &&
      (rawScenario.platform !== storedScenario.platform ||
        !matchesScenarioId(rawScenario.id, storedScenario.id) ||
        rawScenario.title !== storedScenario.title ||
        rawScenario.difficulty !== storedScenario.difficulty)
    ) {
      return { ok: false, error: "Scenario payload integrity check failed" };
    }
    return { ok: true, scenario: storedScenario };
  }

  if (
    rawScenario &&
    (rawScenario.platform !== session.platform ||
      rawScenario.difficulty !== session.difficulty ||
      rawScenario.title !== session.scenarioTitle ||
      (session.scenarioId && !matchesScenarioId(rawScenario.id, session.scenarioId)))
  ) {
    return { ok: false, error: "Scenario does not match the active session" };
  }

  if (!rawScenario) return { ok: true, scenario: null };
  // Without a stored payload the ticket is all there is to describe a player view.
  const description = rawScenario.description ?? rawScenario.incidentTicket.description;
  return { ok: true, scenario: { ...rawScenario, description } };
}
