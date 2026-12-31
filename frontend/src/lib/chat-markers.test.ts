import { describe, expect, it } from "vitest";
import { scoreTurn, visibleReply } from "./chat-markers";
import type { InvestigationPhase } from "@shared/types/chat";
import type { TurnFeedback } from "@shared/types/turn-feedback";

const VALID_PHASES: InvestigationPhase[] = [
  "reading",
  "context",
  "facts",
  "theory",
  "action",
];

describe("scoreTurn with inline markers (no tool call)", () => {
  it("extracts a valid phase marker", () => {
    expect(scoreTurn("Some text [PHASE:context] more text", null).phase).toBe("context");
  });

  it("returns null when no phase marker exists", () => {
    expect(scoreTurn("No phase here", null).phase).toBeNull();
  });

  it("returns null for invalid phase value", () => {
    expect(scoreTurn("[PHASE:invalid]", null).phase).toBeNull();
  });

  it.each(VALID_PHASES)("recognizes phase: %s", (phase) => {
    expect(scoreTurn(`[PHASE:${phase}]`, null).phase).toBe(phase);
  });

  it("extracts bonus score events", () => {
    const { events, scoreSource } = scoreTurn("[SCORE:efficiency:+5:Good work]", null);
    expect(scoreSource).toBe("inline");
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: "bonus",
      dimension: "efficiency",
      points: 5,
      reason: "Good work",
    });
  });

  it("extracts penalty score events", () => {
    const { events } = scoreTurn("[SCORE:safety:-3:Unsafe action]", null);
    expect(events).toHaveLength(1);
    expect(events[0].type).toBe("penalty");
    expect(events[0].points).toBe(3);
  });

  it("extracts multiple score events", () => {
    const content = "[SCORE:efficiency:+2:Fast] some text [SCORE:safety:-1:Risky]";
    expect(scoreTurn(content, null).events).toHaveLength(2);
  });

  it("ignores invalid dimension names", () => {
    expect(scoreTurn("[SCORE:bogus:+5:Nope]", null).events).toHaveLength(0);
  });

  it("returns no events and source none when no markers exist", () => {
    expect(scoreTurn("No markers here", null)).toMatchObject({ events: [], scoreSource: "none" });
  });

  it("reads the [RESOLVED] marker", () => {
    expect(scoreTurn("The issue is [RESOLVED] now", null).resolved).toBe(true);
    expect(scoreTurn("Still investigating", null).resolved).toBe(false);
  });
});

describe("scoreTurn with a turn_feedback call", () => {
  const feedback: TurnFeedback = {
    phase: "facts",
    scores: [
      { dimension: "safety", points: 3, reason: "Dashboard first" },
      { dimension: "efficiency", points: -1, reason: "Skipped ahead" },
    ],
    resolved: true,
  };

  it("turns the call into signed-to-typed scoring events", () => {
    const turn = scoreTurn("Plain reply text.", feedback);
    expect(turn.phase).toBe("facts");
    expect(turn.resolved).toBe(true);
    expect(turn.scoreSource).toBe("tool");
    expect(turn.events).toMatchObject([
      { type: "bonus", dimension: "safety", points: 3, reason: "Dashboard first" },
      { type: "penalty", dimension: "efficiency", points: 1, reason: "Skipped ahead" },
    ]);
  });

  it("ignores inline score markers in the same reply, so nothing counts twice", () => {
    const turn = scoreTurn("Text [PHASE:context] [SCORE:accuracy:+5:dup]", feedback);
    expect(turn.events).toHaveLength(2);
    expect(turn.events.map((event) => event.dimension)).not.toContain("accuracy");
    expect(turn.phase).toBe("facts");
  });
});

describe("visibleReply", () => {
  it("hides every marker", () => {
    expect(
      visibleReply("The team opened it.\n[CHANGED:route shop: spec.rules[0].host is a.example.com]\n[PHASE:action]\n[SCORE:safety:+2:Asked first]\n[RESOLVED]"),
    ).toBe("The team opened it.");
  });
});
