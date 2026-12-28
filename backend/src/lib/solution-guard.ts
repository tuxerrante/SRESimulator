import type { Scenario } from "../../../shared/types/game";
import type { TurnFeedback } from "../../../shared/types/turn-feedback";

/** Description words in a row that count as a leak; a shorter description leaks when quoted whole. */
const LEAK_WORDS = 10;
/** Below this, ordinary sentences would match the description. */
const MIN_WORDS = 5;
/** Most characters held back, so a link that never closes cannot stop the reply. */
const MAX_HELD = 2000;
const REPLACEMENT =
  "\n\nHold on, I was about to give the answer away. Tell me what you have found so far, and we will work it out from the evidence.";
const REDACTED_REASON = "Reason withheld to avoid a spoiler";

// Parts the player does not see as text. A score reason is shown, so only its prefix is hidden.
const HIDDEN = /\[(?:PHASE:\w+|RESOLVED)\]|\[SCORE:\w+:[+-]?\d+:|\]\(\s*[^\s)]*(?:\s+["'][^"']*["'])?\s*\)/g;
// The end of a streamed text that may still change: an open link target, or the last word or marker.
const OPEN = /(?:\]\(\s*(?:[^\s)]+\s+(?:["'][^"']*(?:["']\s*)?)?)?|\S+)$/;
// A name with a number in it (`prod-eastus-01-worker-2`) is one word.
const WORD = /(?:[\p{L}\p{N}]+-)*\p{L}*\p{N}[\p{L}\p{N}]*|[\p{L}\p{N}]+/gu;

function words(text: string, open = false): string[] {
  let seen = text.normalize("NFKC").replace(HIDDEN, " ");
  if (open) seen = seen.replace(OPEN, " ");
  return seen.replace(/[*~`\p{Cf}\p{M}]+/gu, "").toLowerCase().match(WORD) ?? [];
}

function grams(list: string[], size: number): string[] {
  return list.slice(size - 1).map((_, i) => list.slice(i, i + size).join(" "));
}

/** The word runs only the hidden description has; the player may read the rest on screen. */
function hiddenGrams(scenario: Scenario | null): { size: number; hidden: Set<string> } {
  const description = words(scenario?.description ?? "");
  const size = Math.min(LEAK_WORDS, description.length);
  if (!scenario || size < MIN_WORDS) return { size: 0, hidden: new Set() };
  const { title, incidentTicket: ticket, clusterContext: cluster } = scenario;
  const visible = [
    title, ticket.title, ticket.description, ticket.customerImpact, cluster.status,
    ...cluster.recentEvents,
    ...cluster.alerts.map((alert) => `${alert.name} ${alert.message}`),
  ].flatMap((text) => grams(words(text), size));
  const hidden = new Set(grams(description, size));
  visible.forEach((gram) => hidden.delete(gram));
  return { size, hidden };
}

/** Whether a complete model text repeats the hidden scenario description. */
export function leaksSolution(text: string, scenario: Scenario | null): boolean {
  const { size, hidden } = hiddenGrams(scenario);
  return hidden.size > 0 && grams(words(text), size).some((gram) => hidden.has(gram));
}

/**
 * Finds the hidden description in a streamed reply. The last words are always
 * held back, so a leak is found before any of it is sent. `text` is safe to
 * send; on a leak it is a fixed line that replaces the held text.
 */
export function createSolutionGuard(scenario: Scenario | null) {
  const { size, hidden } = hiddenGrams(scenario);
  let held = "";

  /** Where the last `size` words start. The cut is at whitespace, so it never splits a marker or a link. */
  function sendableLength(sendableWords: number): number {
    const min = Math.max(0, held.length - MAX_HELD);
    if (sendableWords < 0) return min;
    for (let cut = held.length - 1; cut > min; cut -= 1) {
      const wordStart = /^\s\S/.test(held.slice(cut - 1, cut + 1));
      if (wordStart && words(held.slice(0, cut), true).length <= sendableWords) return cut;
    }
    return min;
  }

  function release(final: boolean): { text: string; leaked: boolean } {
    const list = hidden.size > 0 ? words(held, !final) : [];
    if (grams(list, size).some((gram) => hidden.has(gram))) {
      held = "";
      return { text: REPLACEMENT, leaked: true };
    }
    const cut = final || hidden.size === 0 ? held.length : sendableLength(list.length - size);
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
  };
}

/** Turn feedback with all score reasons replaced when together they repeat the description. */
export function redactFeedback(feedback: TurnFeedback, scenario: Scenario | null): TurnFeedback {
  if (!leaksSolution(feedback.scores.map((score) => score.reason).join(" "), scenario)) return feedback;
  return { ...feedback, scores: feedback.scores.map((score) => ({ ...score, reason: REDACTED_REASON })) };
}
