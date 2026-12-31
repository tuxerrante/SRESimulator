import { encode } from "gpt-tokenizer";
import type { AiTextMessage } from "./ai-runtime";
import { extractFacts, extractHypotheses } from "./nlp-extract";
import {
  TURN_FEEDBACK_TOOL_NAME,
  extractOutsideChanges,
  parseTurnFeedbackArguments,
  resolveTurnFeedback,
} from "../../../shared/types/turn-feedback";
import { extractCommandBlocks } from "../../../shared/commandBlocks";

/**
 * Best-effort retained state extracted during history compaction.
 * Structured fields (phase, commands, scores) use regex; natural-language
 * fields (facts, hypotheses) use compromise NLP for sentence-level analysis.
 */
export interface RetainedState {
  phase: string;
  knownFacts: string[];
  hypotheses: string[];
  /** Commands suggested by the DM or referenced by the user (may include unexecuted suggestions). */
  mentionedCommands: string[];
  unresolvedQuestions: string[];
  /** What the coach said other people changed outside the Terminal. */
  outsideChanges: string[];
  summaryOfDiscussion: string;
}

function envInt(key: string, fallback: number, min: number = 1): number {
  const raw = process.env[key];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed)) return fallback;
  if (parsed < min) {
    console.warn(`[context-compactor] ${key}=${parsed} is below minimum ${min}, using ${min}`);
    return min;
  }
  return parsed;
}

const COMPACTION_TOKEN_BUDGET = envInt("COMPACTION_TOKEN_BUDGET", 12_000, 1000);

const RETAINED_TAIL_MESSAGES = envInt("COMPACTION_TAIL_MESSAGES", 4, 1);

/** BPE token count using o200k_base (GPT-4o / GPT-5 tokenizer). */
export function estimateTokens(text: string): number {
  return encode(text).length;
}

// ts-unused-exports:disable-next-line
export function estimateMessagesTokens(messages: AiTextMessage[]): number {
  let total = 0;
  for (const m of messages) {
    total += estimateTokens(m.content) + 4;
    // A replayed tool call goes out as a call plus its acknowledgement.
    if (m.toolCall) total += estimateTokens(m.toolCall.arguments) + 12;
  }
  return total;
}

function extractCommandsFromContent(content: string, cmdSet: Set<string>): void {
  for (const { command } of extractCommandBlocks(content)) {
    cmdSet.delete(command);
    cmdSet.add(command);
  }
}

/**
 * The newest text whose sentences are parsed, and the most facts and questions
 * compared with each other: the player sends the history, and both would take
 * seconds on a crafted one. A long game stays below them.
 */
const MAX_PARSED_CHARS = 40_000;
const MAX_COMPARED = 100;

/**
 * Hybrid extraction: regex for structured markers (phase, commands, scores,
 * questions); NLP (compromise) for natural-language facts and hypotheses.
 * Uses Set-based dedup internally, keeps newest items when caps are exceeded.
 */
function extractRetainedState(messages: AiTextMessage[]): RetainedState {
  let phase = "reading";
  const factsSet = new Set<string>();
  const factsList: string[] = [];
  const hypothesesSet = new Set<string>();
  const hypothesesList: string[] = [];
  const commandsSet = new Set<string>();
  const questionsSet = new Set<string>();
  const questionsList: string[] = [];
  const summaryParts: string[] = [];
  const outsideChanges: string[] = [];

  let olderChars = messages.reduce((sum, { content }) => sum + content.length, 0);

  for (const msg of messages) {
    const content = msg.content;
    const parsed = olderChars <= MAX_PARSED_CHARS;
    olderChars -= content.length;
    // A reply's verdict is its turn_feedback call when it made one, its
    // inline markers otherwise; resolveTurnFeedback never reads both.
    const toolFeedback = msg.toolCall?.name === TURN_FEEDBACK_TOOL_NAME
      ? parseTurnFeedbackArguments(msg.toolCall.arguments)
      : null;
    const verdict = resolveTurnFeedback(content, toolFeedback);

    if (verdict.phase) phase = verdict.phase;

    extractCommandsFromContent(content, commandsSet);

    if (msg.role === "user") {
      for (const h of parsed ? extractHypotheses(content) : []) {
        if (!hypothesesSet.has(h)) {
          hypothesesSet.add(h);
          hypothesesList.push(h);
        }
      }

      if (content.match(/\?$/m)) {
        const questions = content.split("\n").filter(l => l.trim().endsWith("?"));
        for (const q of questions) {
          const trimmed = q.trim().slice(0, 150);
          if (trimmed && !questionsSet.has(trimmed)) {
            questionsSet.add(trimmed);
            questionsList.push(trimmed);
          }
        }
      }
    }

    if (msg.role === "assistant") {
      for (const f of parsed ? extractFacts(content) : []) {
        if (!factsSet.has(f)) {
          factsSet.add(f);
          factsList.push(f);
        }
      }

      outsideChanges.push(...extractOutsideChanges(content));

      for (const score of verdict.scores) {
        const signed = score.points >= 0 ? `+${score.points}` : `${score.points}`;
        summaryParts.push(`Score ${score.dimension}: ${signed} (${score.reason})`);
      }
    }
  }

  const resolvedQuestions = new Set<string>();
  const facts = keepNewest(factsList, MAX_COMPARED).map((fact) => fact.toLowerCase());
  const questions = keepNewest(questionsList, MAX_COMPARED);
  for (const q of questions) {
    const qWords = q.toLowerCase().split(/\s+/).filter(w => w.length > 3);
    if (facts.some((fact) => qWords.filter(w => fact.includes(w)).length >= 2)) resolvedQuestions.add(q);
  }

  return {
    phase,
    knownFacts: keepNewest(factsList, 15),
    hypotheses: keepNewest(hypothesesList, 5),
    mentionedCommands: keepNewest([...commandsSet], 20),
    unresolvedQuestions: keepNewest(questions.filter(q => !resolvedQuestions.has(q)), 10),
    outsideChanges,
    summaryOfDiscussion: summaryParts.join("; "),
  };
}

/** Keep the N most recent items (items added later are at higher indices). */
function keepNewest(items: string[], max: number): string[] {
  if (items.length <= max) return items;
  return items.slice(items.length - max);
}

function buildCompactionMessage(state: RetainedState, compactedCount: number): string {
  const sections: string[] = [
    `[Context compacted: ${compactedCount} earlier messages summarized below]`,
    "",
    `**Current investigation phase:** ${state.phase}`,
  ];

  if (state.knownFacts.length > 0) {
    sections.push("", "**Known facts:**");
    for (const f of state.knownFacts) {
      sections.push(`- ${f}`);
    }
  }

  if (state.hypotheses.length > 0) {
    sections.push("", "**User hypotheses:**");
    for (const h of state.hypotheses) {
      sections.push(`- ${h}`);
    }
  }

  if (state.outsideChanges.length > 0) {
    sections.push("", "**Changes other people made, already in effect:**");
    for (const change of state.outsideChanges) {
      sections.push(`- ${change}`);
    }
  }

  if (state.mentionedCommands.length > 0) {
    sections.push("", "**Commands suggested or run:**");
    for (const c of state.mentionedCommands) {
      const normalized = c.replace(/\s+/g, " ").trim();
      sections.push("- `" + normalized + "`");
    }
  }

  if (state.unresolvedQuestions.length > 0) {
    sections.push("", "**Open questions:**");
    for (const q of state.unresolvedQuestions) {
      sections.push(`- ${q}`);
    }
  }

  if (state.summaryOfDiscussion) {
    sections.push("", `**Scoring history:** ${state.summaryOfDiscussion}`);
  }

  return sections.join("\n");
}

export interface CompactionResult {
  messages: AiTextMessage[];
  compacted: boolean;
  originalCount: number;
  compactedCount: number;
  estimatedTokensBefore: number;
  estimatedTokensAfter: number;
  retainedState: RetainedState | null;
}

/**
 * Compact chat history when estimated token count exceeds budget.
 * Older messages are replaced with a structured summary that preserves
 * investigation phase, known facts, hypotheses, executed commands, and
 * open questions. Recent messages (tail) are kept verbatim.
 */
export function compactHistory(
  messages: AiTextMessage[],
  systemPromptTokens: number = 0,
  budget: number = COMPACTION_TOKEN_BUDGET
): CompactionResult {
  const originalCount = messages.length;
  const estimatedTokensBefore = estimateMessagesTokens(messages);
  const effectiveBudget = Math.max(budget - systemPromptTokens, 2000);

  if (estimatedTokensBefore <= effectiveBudget || messages.length <= RETAINED_TAIL_MESSAGES) {
    return {
      messages,
      compacted: false,
      originalCount,
      compactedCount: 0,
      estimatedTokensBefore,
      estimatedTokensAfter: estimatedTokensBefore,
      retainedState: null,
    };
  }

  const tailStart = Math.max(0, messages.length - RETAINED_TAIL_MESSAGES);
  const headMessages = messages.slice(0, tailStart);
  const tailMessages = messages.slice(tailStart);

  const retainedState = extractRetainedState(headMessages);
  const compactionMsg = buildCompactionMessage(retainedState, headMessages.length);

  const compactedMessages: AiTextMessage[] = [
    { role: "user", content: compactionMsg },
    { role: "assistant", content: "Understood. I have the full investigation context from the compacted history above. Let's continue from where we left off." },
    ...tailMessages,
  ];

  const estimatedTokensAfter = estimateMessagesTokens(compactedMessages);

  return {
    messages: compactedMessages,
    compacted: true,
    originalCount,
    compactedCount: headMessages.length,
    estimatedTokensBefore,
    estimatedTokensAfter,
    retainedState,
  };
}
