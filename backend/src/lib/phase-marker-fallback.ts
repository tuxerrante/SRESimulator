import type { InvestigationPhase } from "../../../shared/types/chat";

const VALID_PHASES: readonly InvestigationPhase[] = [
  "reading",
  "context",
  "facts",
  "theory",
  "action",
];

// The pattern shared/types/turn-feedback.ts reads for the frontend and the
// context compactor.
const PHASE_MARKER = /\[PHASE:\w+\]/;
// A marker is short, so a tail this long always holds the part of one that a
// chunk boundary cut off.
const TAIL_LENGTH = 64;

export interface PhaseMarkerFallback {
  /** Feed every streamed text chunk, in order. */
  observe(chunk: string): void;
  /**
   * The text to stream after the last chunk: a `[PHASE:<current phase>]` line
   * when the reply carried no phase marker, otherwise null.
   */
  fallbackChunk(): string | null;
}

/**
 * Guarantees every chat reply ends up with a phase marker, without inventing
 * a phase change.
 *
 * Some free models drop the marker lines, and the client sends the raw reply
 * back as history, so one markerless reply teaches the model to keep leaving
 * them out. Restating the current phase keeps the UI where it is (the same
 * no-op an unchanged marker is) and puts a marker back into that history.
 * Only the model advances a phase. A code-only reply, which the prompt asks
 * the model not to send, gets the marker too; nothing is added to its text.
 */
export function createPhaseMarkerFallback(
  currentPhase: InvestigationPhase,
): PhaseMarkerFallback {
  let seen = false;
  let tail = "";
  return {
    observe(chunk) {
      if (seen) return;
      const window = tail + chunk;
      if (PHASE_MARKER.test(window)) {
        seen = true;
        return;
      }
      tail = window.slice(-TAIL_LENGTH);
    },
    fallbackChunk() {
      if (seen || !VALID_PHASES.includes(currentPhase)) return null;
      return `\n[PHASE:${currentPhase}]`;
    },
  };
}
