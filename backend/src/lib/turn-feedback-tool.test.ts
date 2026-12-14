import { describe, expect, it } from "vitest";
import {
  parseTurnFeedbackArguments,
  resolveTurnFeedback,
  sanitizeTurnFeedback,
} from "../../../shared/types/turn-feedback";
import { TURN_FEEDBACK_TOOL, toModelHistoryMessage } from "./turn-feedback-tool";

const score = (dimension: string, points: unknown, reason: unknown = "why") => ({
  dimension,
  points,
  reason,
});

describe("turn feedback validation", () => {
  it("accepts a well-formed call", () => {
    expect(parseTurnFeedbackArguments(JSON.stringify({
      phase: "facts",
      scores: [score("safety", 3, "Checked dashboards"), score("efficiency", -1, "Skipped ahead")],
      resolved: false,
    }))).toEqual({
      phase: "facts",
      scores: [
        { dimension: "safety", points: 3, reason: "Checked dashboards" },
        { dimension: "efficiency", points: -1, reason: "Skipped ahead" },
      ],
      resolved: false,
    });
  });

  it.each([
    ["an unknown dimension", score("speed", 2)],
    ["a fractional value", score("safety", 2.5)],
    ["a zero", score("safety", 0)],
    ["a value above the scale", score("safety", 6)],
    ["a value below the scale", score("safety", -6)],
    ["a string value", score("safety", "+3")],
    ["no reason", score("safety", 3, "  ")],
    ["a non-string reason", score("safety", 3, 42)],
    ["a non-object entry", "safety:+3"],
  ])("drops a score with %s, and invents none in its place", (_label, bad) => {
    const feedback = sanitizeTurnFeedback({ phase: "facts", scores: [bad] });
    expect(feedback?.scores).toEqual([]);
  });

  it("keeps the valid score next to a dropped one", () => {
    const feedback = sanitizeTurnFeedback({
      scores: [score("speed", 2), score("accuracy", 5, "Root cause")],
    });
    expect(feedback?.scores).toEqual([{ dimension: "accuracy", points: 5, reason: "Root cause" }]);
  });

  it("drops every score when there are more than two, since none can be preferred", () => {
    const feedback = sanitizeTurnFeedback({
      phase: "facts",
      scores: [score("safety", 1), score("accuracy", 1), score("efficiency", 1)],
    });
    expect(feedback).toEqual({ phase: "facts", scores: [], resolved: false });
  });

  it("leaves out an unknown phase rather than guessing one", () => {
    expect(sanitizeTurnFeedback({ phase: "fixing", scores: [score("safety", 1, "ok")] })).toEqual({
      scores: [{ dimension: "safety", points: 1, reason: "ok" }],
      resolved: false,
    });
  });

  it.each([
    ["an empty object", {}],
    ["a misspelled call", { phse: "facts", score: [score("safety", 2)] }],
    ["an unknown phase and no valid score", { phase: "fixing", scores: [score("luck", 2)] }],
    ["only a resolution", { scores: [], resolved: true }],
  ])("returns nothing for %s, so it cannot shut out a valid call", (_label, value) => {
    expect(sanitizeTurnFeedback(value)).toBeNull();
  });

  it("treats only a literal true as resolved", () => {
    expect(sanitizeTurnFeedback({ phase: "action", scores: [], resolved: "true" })?.resolved).toBe(false);
    expect(sanitizeTurnFeedback({ phase: "action", scores: [], resolved: true })?.resolved).toBe(true);
  });

  it("bounds the reason length", () => {
    const feedback = sanitizeTurnFeedback({ scores: [score("safety", 1, "x".repeat(500))] });
    expect(feedback?.scores[0].reason).toHaveLength(160);
  });

  it.each(["", "not json", "[]", "null", '"text"', '{"phase":"facts"'])(
    "returns nothing for arguments that are not a feedback object: %j",
    (raw) => {
      expect(parseTurnFeedbackArguments(raw)).toBeNull();
    },
  );

  it("matches the schema the model is shown", () => {
    const params = TURN_FEEDBACK_TOOL.parameters as {
      properties: {
        phase: { enum: string[] };
        scores: { maxItems: number; items: { properties: Record<string, Record<string, unknown>> } };
      };
    };
    const { phase, scores } = params.properties;
    expect(phase.enum).toEqual(["reading", "context", "facts", "theory", "action"]);
    expect(scores.maxItems).toBe(2);
    expect(scores.items.properties.dimension.enum).toEqual([
      "efficiency", "safety", "documentation", "accuracy",
    ]);
    const { minimum, maximum } = scores.items.properties.points as { minimum: number; maximum: number };
    // The schema's bounds are accepted, one step past them is not.
    expect(sanitizeTurnFeedback({ scores: [score("safety", maximum)] })?.scores).toHaveLength(1);
    expect(sanitizeTurnFeedback({ scores: [score("safety", minimum)] })?.scores).toHaveLength(1);
    expect(sanitizeTurnFeedback({ scores: [score("safety", maximum + 1)] })).toBeNull();
    expect(sanitizeTurnFeedback({ scores: [score("safety", minimum - 1)] })).toBeNull();
  });
});

describe("resolveTurnFeedback", () => {
  const tool = { phase: "facts" as const, scores: [{ dimension: "safety" as const, points: 3, reason: "tool" }], resolved: false };

  it("scores a reply that carries both a call and markers once, from the call", () => {
    const verdict = resolveTurnFeedback("Nice. [PHASE:context] [SCORE:accuracy:+5:inline]", tool);
    expect(verdict.scores).toEqual(tool.scores);
    expect(verdict.scoreSource).toBe("tool");
    expect(verdict.phase).toBe("facts");
  });

  it("falls back to inline markers when the call carried no valid score", () => {
    const verdict = resolveTurnFeedback(
      "[SCORE:accuracy:+5:inline]",
      { phase: "facts", scores: [], resolved: false },
    );
    expect(verdict.scores).toEqual([{ dimension: "accuracy", points: 5, reason: "inline" }]);
    expect(verdict.scoreSource).toBe("inline");
    expect(verdict.phase).toBe("facts");
  });

  it("reads a saved transcript with markers and no call", () => {
    const verdict = resolveTurnFeedback(
      "Done. [PHASE:action] [SCORE:safety:-2:Risky] [SCORE:bogus:+1:x] [RESOLVED]",
      null,
    );
    expect(verdict).toEqual({
      phase: "action",
      scores: [{ dimension: "safety", points: -2, reason: "Risky" }],
      resolved: true,
      scoreSource: "inline",
    });
  });

  it("reports an unscored reply as such", () => {
    expect(resolveTurnFeedback("Just text.", null)).toEqual({
      phase: null,
      scores: [],
      resolved: false,
      scoreSource: "none",
    });
  });
});

describe("toModelHistoryMessage", () => {
  const feedback = { phase: "context", scores: [score("documentation", 2, "Key facts")], resolved: false };

  it("replays a kept assistant verdict as a turn_feedback call in tool mode", () => {
    expect(toModelHistoryMessage({ role: "assistant", content: "Nice.", feedback }, "tool")).toEqual({
      role: "assistant",
      content: "Nice.",
      toolCall: { name: "turn_feedback", arguments: JSON.stringify(feedback) },
    });
  });

  it("re-validates what the client sent instead of trusting it", () => {
    const tampered = { phase: "context", scores: [score("documentation", 25, "Generous")] };
    const message = toModelHistoryMessage({ role: "assistant", content: "Nice.", feedback: tampered }, "tool");
    expect(JSON.parse(message.toolCall!.arguments)).toEqual({ phase: "context", scores: [], resolved: false });
    expect(toModelHistoryMessage({ role: "assistant", content: "Nice.", feedback: "x" }, "tool"))
      .toEqual({ role: "assistant", content: "Nice." });
  });

  it("keeps plain text for users and replies without feedback", () => {
    expect(toModelHistoryMessage({ role: "user", content: "hi", feedback }, "tool"))
      .toEqual({ role: "user", content: "hi" });
    expect(toModelHistoryMessage({ role: "assistant", content: "Nice." }, "hybrid"))
      .toEqual({ role: "assistant", content: "Nice." });
  });

  it.each(["hybrid", "markers"] as const)(
    "renders a repaired score as the marker lines the reply lacks (%s)",
    (mode) => {
      const repaired = { scores: [score("safety", -2, "Skipped [the] dashboard")], resolved: false };
      expect(toModelHistoryMessage({ role: "assistant", content: "Hmm. [PHASE:facts]", feedback: repaired }, mode))
        .toEqual({ role: "assistant", content: "Hmm. [PHASE:facts]\n[SCORE:safety:-2:Skipped the dashboard]" });
      // A reply that already carries its markers is left as it is.
      const marked = "Nice. [PHASE:context]\n[SCORE:documentation:+2:Key facts]";
      expect(toModelHistoryMessage({ role: "assistant", content: marked, feedback }, mode).content).toBe(marked);
    },
  );
});
