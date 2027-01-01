import type { Scenario } from "../../../shared/types/game";
import type { TurnFeedback } from "../../../shared/types/turn-feedback";
import type { TerminalHistoryEntry } from "./reported-terminal";

/** Description words in a row that count as a leak; a shorter description leaks when quoted whole. */
const LEAK_WORDS = 10;
/**
 * For Terminal output, which must print the error texts the description names
 * as evidence, and for the coach once something was changed: it must be
 * able to confirm the cause and the fix in the words that describe them.
 */
export const LONG_LEAK_WORDS = 20;
/** Below this, ordinary sentences would match the description. */
const MIN_WORDS = 5;
/** Most characters held back, so text without spaces cannot stop the reply. */
const MAX_HELD = 2000;
const REPLACEMENT =
  "\n\nHold on, I was about to give the answer away. Tell me what you have found so far, and we will work it out from the evidence.";
const REDACTED_REASON = "Reason withheld to avoid a spoiler";

// Parts the player does not see as text. A score reason is shown, so only its prefix is hidden.
const HIDDEN = /\[(?:PHASE:\w+|RESOLVED)\]|\[SCORE:\w+:[+-]?\d+:|\[CHANGED:|\]\([^\s)\]]*\)/g;
// The coach may suggest any command, also one the description names as evidence.
// A code block may name the tool only as its language.
const COMMAND = /(?:(?:^[ \t]*|`)(?:oc|kubectl|az) |```(?:oc|kubectl|az)\n)[^`\n]*/gm;
const WORD = /[\p{L}\p{N}]+(?:-[\p{L}\p{N}]+)*/gu;

function words(text: string): string[] {
  const seen = text.normalize("NFKC").replace(COMMAND, " ").replace(HIDDEN, " ").replace(/[*~`\p{Cf}\p{M}]+/gu, "");
  // A name with a number in it (`prod-eastus-01-worker-2`) is one word.
  return (seen.toLowerCase().match(WORD) ?? []).flatMap((word) => (/\p{N}/u.test(word) ? word : word.split("-")));
}

function grams(list: string[], size: number): string[] {
  return list.slice(size - 1).map((_, i) => list.slice(i, i + size).join(" "));
}

/** The word runs only the hidden description has; the player has seen or written the rest. */
function findSecret(scenario: Scenario | null, playerTexts: string[] = [], leakWords = LEAK_WORDS) {
  const description = (scenario?.description ?? "").replace(COMMAND, " ").split(/\s+/).flatMap((part) => {
    const list = words(part);
    return list.map((word) => ({ word, plain: list.length === 1 && !/\p{N}/u.test(word) }));
  });
  const size = Math.min(leakWords, description.length);
  if (!scenario || size < MIN_WORDS) return null;
  const { title, incidentTicket: ticket, clusterContext: cluster } = scenario;
  const visible = [
    title, ticket.title, ticket.description, ticket.customerImpact, cluster.status,
    ...cluster.recentEvents,
    ...cluster.alerts.map((alert) => `${alert.name} ${alert.message}`),
    ...playerTexts,
  ].flatMap((text) => grams(words(text), size));
  // Image names, hosts and paths are many words but no secret: a manifest prints them.
  const hidden = new Set(
    grams(description.map(({ word }) => word), size)
      .filter((_, i) => description.slice(i, i + size).filter(({ plain }) => plain).length * 2 > size),
  );
  visible.forEach((gram) => hidden.delete(gram));
  return { size, isIn: (text: string) => grams(words(text), size).some((gram) => hidden.has(gram)) };
}

const WITHHELD_DESCRIPTION =
  "Not given to you yet, because the player has run no command. You do not know the cause: do not guess it, and neither confirm nor reject a theory. Nobody the player asks knows more than the ticket says. Help the player read the ticket and the Dashboard, then suggest the first check.";

/** Whether the player ran a command: a refused one never ran and shows no evidence. */
export function hasRunCommand(history: readonly TerminalHistoryEntry[]): boolean {
  return history.some(({ mode }) => mode !== "refused");
}

/**
 * What ranks the knowledge base sections for the scenario. Before the first
 * command only text the player has seen does: sections picked with the hidden
 * description, or with a Dashboard nobody opened, would point the coach at the
 * cause.
 */
export function knowledgeQueryTerms(
  scenario: Scenario | null,
  history: readonly TerminalHistoryEntry[],
  dashboardOpened: boolean,
): string[] {
  if (!scenario) return [];
  const { title, description, incidentTicket, clusterContext } = scenario;
  const alerts = clusterContext.alerts.map((alert) => alert.name);
  if (hasRunCommand(history)) return [title, description, ...alerts];
  return [
    title, incidentTicket.title, incidentTicket.description,
    ...(dashboardOpened ? [...clusterContext.recentEvents, ...alerts] : []),
  ];
}

/**
 * The scenario as the coach may know it. Before the first command nothing the
 * player saw can back a finding, so the hidden description stays out of the
 * prompt: the guard below cannot see a paraphrase, and a model cannot give
 * away what it was not told.
 */
export function scenarioForCoach(
  scenario: Scenario | null,
  history: readonly TerminalHistoryEntry[],
): Scenario | null {
  if (!scenario || hasRunCommand(history)) return scenario;
  return { ...scenario, description: WITHHELD_DESCRIPTION };
}

/** Whether a complete model text repeats the hidden scenario description. */
export function leaksSolution(
  text: string,
  scenario: Scenario | null,
  playerTexts?: string[],
  leakWords?: number,
): boolean {
  return findSecret(scenario, playerTexts, leakWords)?.isIn(text) ?? false;
}

/**
 * Finds the hidden description in a streamed reply. The last words are always
 * held back, so a leak is found before any of it is sent. `text` is safe to
 * send; on a leak it is a fixed line that replaces the held text. The coach may
 * repeat `playerTexts`, or it could not confirm a correct answer.
 */
export function createSolutionGuard(scenario: Scenario | null, playerTexts?: string[], leakWords?: number) {
  const secret = findSecret(scenario, playerTexts, leakWords);
  let held = "";

  function release(final: boolean): { text: string; leaked: boolean } {
    // The last word, marker or link may still change, so it does not count yet.
    const open = !final && held.length <= MAX_HELD;
    const counted = open ? held.replace(/\S+$/, "") : held;
    if (secret?.isIn(counted)) {
      held = "";
      return { text: REPLACEMENT, leaked: true };
    }
    let cut = held.length;
    if (secret && !final) {
      // Hold back whole words from the end. No word, marker or link target contains a space.
      let count = 0;
      cut = counted.length;
      for (const part of counted.split(/(?<=\s)/).reverse()) {
        if (count >= secret.size) break;
        count += words(part).length;
        cut -= part.length;
      }
      // Keep a command whole, or its rest would count as prose.
      for (const { index, 0: command } of held.matchAll(COMMAND)) {
        if (index < cut && cut < index + command.length) cut = index;
      }
      cut = Math.max(cut, held.length - MAX_HELD);
    }
    const text = held.slice(0, cut);
    held = held.slice(cut);
    return { text, leaked: false };
  }

  return {
    push(chunk: string) {
      held += chunk;
      return release(false);
    },
    /** The held text once the stream is over. Safe to call again. */
    end: () => release(true),
    /** Turn feedback with all score reasons replaced when together they repeat the description. */
    redact(feedback: TurnFeedback): TurnFeedback {
      if (!secret?.isIn(feedback.scores.map(({ reason }) => reason).join(" "))) return feedback;
      return { ...feedback, scores: feedback.scores.map((score) => ({ ...score, reason: REDACTED_REASON })) };
    },
  };
}
