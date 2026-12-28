import type { Scenario } from "../../../shared/types/game";
import type { TurnFeedback } from "../../../shared/types/turn-feedback";

/** Consecutive description words that count as a leak. */
const LEAK_WORDS = 10;
// A description shorter than LEAK_WORDS leaks when quoted whole, down to this
// many words; below that, ordinary sentences would match it.
const MIN_LEAK_WORDS = 8;
// Of those words, how many the player cannot already see: quoting the ticket
// plus a word or two that happen to follow in the description is no leak.
const MIN_HIDDEN_WORDS = 5;
// A description passage shared with visible text for this many tokens is a
// quote of it; shorter overlaps are common phrases.
const VISIBLE_RUN_TOKENS = 4;

// Emphasis marks and invisible characters inside a word (`sto**ra**ge`, a
// zero-width space) do not show once rendered, so they do not split it.
const TOKEN = /[\p{L}\p{N}\p{M}]+(?:[*~`\p{Cf}]+[\p{L}\p{N}\p{M}]+)*/gu;
const JOINERS = /[*~`\p{Cf}]+/gu;
const ONLY_JOINERS = /^[*~`\p{Cf}]*$/u;
// An inline marker ([SCORE:...]) still open at the end of the text. Bounded, so
// a bracket that never closes cannot hold back the rest of the reply.
const OPEN_MARKER = /\[[A-Z]{0,8}(?::[^\]\n]{0,200})?$/;

const REPLACEMENT_LINE =
  "Hold on, I was about to give the answer away. Tell me what you have found so far, and we will work it out from the evidence.";
const REDACTED_REASON = "Reason withheld to avoid a spoiler";

interface Token {
  text: string;
  start: number;
  end: number;
}

function tokenize(text: string): Token[] {
  return Array.from(text.matchAll(TOKEN), (match) => ({
    text: match[0].replace(JOINERS, "").normalize("NFKC").toLowerCase(),
    start: match.index,
    end: match.index + match[0].length,
  }));
}

interface HiddenText {
  tokens: string[];
  /** The whitespace-separated word each token is part of: `master-2` is one word, two tokens. */
  words: number[];
  visible: boolean[];
  threshold: number;
}

function visibleTexts(scenario: Scenario): string[] {
  const { incidentTicket: ticket, clusterContext: cluster } = scenario;
  return [
    scenario.title,
    ticket.title,
    ticket.description,
    ticket.customerImpact,
    cluster.status,
    ...cluster.recentEvents,
    ...cluster.alerts.map((alert) => `${alert.name} ${alert.message}`),
  ];
}

function analyseDescription(scenario: Scenario): HiddenText {
  const { description } = scenario;
  const found = tokenize(description);
  const tokens = found.map((token) => token.text);
  let word = 0;
  const words = found.map((token, i) => {
    if (i > 0 && /\s/.test(description.slice(found[i - 1].end, token.start))) word += 1;
    return word;
  });

  const gramAt = (list: string[], i: number) => list.slice(i, i + VISIBLE_RUN_TOKENS).join(" ");
  const visibleGrams = new Set<string>();
  for (const text of visibleTexts(scenario)) {
    const list = tokenize(text).map((token) => token.text);
    for (let i = 0; i + VISIBLE_RUN_TOKENS <= list.length; i += 1) visibleGrams.add(gramAt(list, i));
  }
  const visible = tokens.map(() => false);
  for (let i = 0; i + VISIBLE_RUN_TOKENS <= tokens.length; i += 1) {
    if (visibleGrams.has(gramAt(tokens, i))) visible.fill(true, i, i + VISIBLE_RUN_TOKENS);
  }

  const threshold = Math.min(LEAK_WORDS, Math.max(MIN_LEAK_WORDS, word + 1));
  return { tokens, words, visible, threshold };
}

/** Whether the description tokens `from`..`to` (inclusive), repeated in a row, are a leak. */
function isLeak(hidden: HiddenText, from: number, to: number): boolean {
  if (hidden.words[to] - hidden.words[from] + 1 < hidden.threshold) return false;
  const hiddenWords = new Set<number>();
  for (let i = from; i <= to; i += 1) {
    if (!hidden.visible[i]) hiddenWords.add(hidden.words[i]);
  }
  return hiddenWords.size >= MIN_HIDDEN_WORDS;
}

/**
 * Follows every run of description words through `text`. Returns the offset
 * where the leaking run starts, or where the longest run still open at the
 * end of the text starts (the text's length when none is). Unless `final`, a
 * token touching the end may still grow, so it can keep a run open but not
 * complete a leak.
 */
function scan(hidden: HiddenText, text: string, final: boolean): { leaked: boolean; from: number } {
  const found = tokenize(text);
  // Description position of the last matched token -> tokens matched so far.
  let runs = new Map<number, number>();
  for (const [index, token] of found.entries()) {
    const partial =
      !final && index === found.length - 1 && ONLY_JOINERS.test(text.slice(token.end));
    const next = new Map<number, number>();
    for (const [position, expected] of hidden.tokens.entries()) {
      if (partial ? !expected.startsWith(token.text) : expected !== token.text) continue;
      const length = (runs.get(position - 1) ?? 0) + 1;
      next.set(position, length);
      if (!partial && isLeak(hidden, position - length + 1, position)) {
        return { leaked: true, from: found[index - length + 1].start };
      }
    }
    runs = next;
  }
  // Nothing can follow the end of the text, so no run stays open there.
  const longest = final ? 0 : Math.max(0, ...runs.values());
  return {
    leaked: false,
    from: longest > 0 ? found[found.length - longest].start : text.length,
  };
}

export interface SolutionGuardResult {
  /** Text that is safe to send now; may be empty. */
  text: string;
  /** The model repeated the hidden description. Reported once; later calls return no text. */
  leaked: boolean;
}

export interface SolutionGuard {
  /** Feed every streamed text chunk, in order. */
  push(chunk: string): SolutionGuardResult;
  /** The text still held back once the stream is over. Safe to call again. */
  end(): SolutionGuardResult;
}

/**
 * Finds the hidden scenario description in a streamed model reply.
 *
 * Text is held back only while it repeats description words in a row, or
 * while an inline marker is open, so a leak never leaves half a `[SCORE:...]`
 * line behind. Case, punctuation and Markdown are ignored. This matches words
 * only: a paraphrase, a translation or an encoding gets through, and only the
 * prompt rule covers those.
 */
export function createSolutionGuard(scenario: Scenario | null): SolutionGuard {
  const hidden = scenario ? analyseDescription(scenario) : null;
  let held = "";
  let stopped = false;

  function release(final: boolean): SolutionGuardResult {
    if (stopped) return { text: "", leaked: false };
    if (!hidden) {
      const text = held;
      held = "";
      return { text, leaked: false };
    }
    const { leaked, from } = scan(hidden, held, final);
    stopped = leaked;
    let text = held.slice(0, from);
    if (leaked || !final) text = text.replace(OPEN_MARKER, "");
    held = leaked ? "" : held.slice(text.length);
    return { text, leaked };
  }

  return {
    push(chunk) {
      held += chunk;
      return release(false);
    },
    end: () => release(true),
  };
}

/** Whether a complete model text repeats the hidden scenario description. */
export function leaksSolution(text: string, scenario: Scenario | null): boolean {
  const guard = createSolutionGuard(scenario);
  return guard.push(text).leaked || guard.end().leaked;
}

/**
 * The in-character text that replaces the rest of a leaking reply. It closes
 * a code block `sent` left open, so the line is not rendered as a command.
 */
export function buildLeakReplacement(sent: string): string {
  const openFence = (sent.match(/^[ \t]*```/gm) ?? []).length % 2 === 1;
  const separator = sent.trim() === "" ? "" : "\n\n";
  return `${openFence ? "\n```" : ""}${separator}${REPLACEMENT_LINE}`;
}

/** Turn feedback with any score reason that repeats the description replaced. */
export function redactFeedback(feedback: TurnFeedback, scenario: Scenario | null): TurnFeedback {
  return {
    ...feedback,
    scores: feedback.scores.map((score) =>
      leaksSolution(score.reason, scenario) ? { ...score, reason: REDACTED_REASON } : score,
    ),
  };
}
