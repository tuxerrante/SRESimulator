import type { ChatMessage, InvestigationPhase } from "@shared/types/chat";
import type { ScoringEvent } from "@shared/types/scoring";
import type { TerminalEntry } from "@shared/types/terminal";
import { actsOnCluster } from "@shared/clusterActions";
import { chargedCommands } from "@/lib/commandCount";
import { visibleReply } from "@/lib/chat-markers";
import { outsideChanges } from "@/lib/terminalContext";

/**
 * The mentor reports one phase per reply and a short game has few replies, so
 * even a careful one skips some: ticket, evidence and fix are enough.
 */
const MIN_PHASES = 3;

/** Costs its own points only: the step was early, not unsafe, so the safety bonus stays. */
export const NO_DASHBOARD_PENALTY = "Ran commands without checking dashboard first";

/** A single point is for a step that came early. It must not cost the 20 points of the safety bonus too. */
const MAX_UNSAFE_POINTS = 1;

interface ResolvedGame {
  messages: readonly ChatMessage[];
  terminalEntries: readonly TerminalEntry[];
  scoringEvents: readonly ScoringEvent[];
  phaseHistory: readonly InvestigationPhase[];
}

/** Whether the fix can have run: a command that changed the cluster, or other people who did. */
export function somethingChanged({ messages, terminalEntries }: Pick<ResolvedGame, "messages" | "terminalEntries">): boolean {
  return (
    outsideChanges(messages).length > 0 ||
    terminalEntries.some(
      (entry) => entry.mode !== "refused" && entry.exitCode === 0 && actsOnCluster(entry.command),
    )
  );
}

/**
 * A model now and then adds `[RESOLVED]` to a reply that asks for the next
 * check. With nothing changed yet, a reply that gives a command or asks a
 * question goes on with the game: a real closing does neither.
 */
export function closesTooEarly(
  reply: string,
  game: Pick<ResolvedGame, "messages" | "terminalEntries">,
): boolean {
  return /```|~~~|[?？](?=[\s*_"'”’»)\]!]|$)/.test(visibleReply(reply)) && !somethingChanged(game);
}

/**
 * The bonuses for resolving the incident. The mentor scores single turns, a
 * few points each, so without them a short correct game would score less than
 * a long one. A clean game of at most 5 commands gets 70 points here: with the
 * mentor's points for a few turns that is a B, and an A takes better turns. The terminal must back the resolution with a command that ran,
 * succeeded and acts on the cluster, unless other people made the fix. The
 * efficiency bonus is for a short path, so unlike the penalties it counts every
 * command, also the mentor's.
 */
export function resolutionBonuses(game: ResolvedGame): ScoringEvent[] {
  const { terminalEntries, scoringEvents, phaseHistory } = game;
  if (!somethingChanged(game)) return [];

  const bonus = (
    dimension: ScoringEvent["dimension"],
    points: number,
    reason: string,
  ): ScoringEvent => ({ type: "bonus", dimension, points, reason, timestamp: Date.now() });

  const bonuses = [bonus("accuracy", 20, "Found the cause and fixed it")];
  if (phaseHistory.length >= MIN_PHASES) {
    bonuses.push(bonus("documentation", 15, "Investigated step by step"));
  }
  const unsafePoints = scoringEvents
    .filter(({ type, dimension, reason }) => type === "penalty" && dimension === "safety" && reason !== NO_DASHBOARD_PENALTY)
    .reduce((sum, { points }) => sum + points, 0);
  if (unsafePoints <= MAX_UNSAFE_POINTS) {
    bonuses.push(bonus("safety", 20, "No unsafe step"));
  }
  const count = chargedCommands(terminalEntries);
  if (count <= 10) {
    bonuses.push(
      bonus(
        "efficiency",
        count <= 5 ? 15 : 5,
        `Resolved with ${count} command${count === 1 ? "" : "s"}, not counting repeated checks${count > 5 ? " (+15 for 5 or fewer)" : ""}`,
      ),
    );
  }
  return bonuses;
}
