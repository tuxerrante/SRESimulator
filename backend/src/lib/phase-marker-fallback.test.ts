import { describe, expect, it } from "vitest";
import type { InvestigationPhase } from "../../../shared/types/chat";
import { createPhaseMarkerFallback } from "./phase-marker-fallback";

function run(chunks: string[], phase: InvestigationPhase): string | null {
  const fallback = createPhaseMarkerFallback(phase);
  for (const chunk of chunks) fallback.observe(chunk);
  return fallback.fallbackChunk();
}

describe("createPhaseMarkerFallback", () => {
  it("restates the current phase when the reply has no marker", () => {
    expect(run(["Good catch. What does the Dashboard show?"], "context")).toBe(
      "\n[PHASE:context]",
    );
  });

  it("adds nothing when the reply carries a marker", () => {
    expect(run(["Nice.\n\n[PHASE:facts]\n[SCORE:safety:+3:Dashboards first]"], "context")).toBeNull();
  });

  it("never advances the phase on its own", () => {
    for (const phase of ["reading", "context", "facts", "theory", "action"] as const) {
      expect(run(["No markers here."], phase)).toBe(`\n[PHASE:${phase}]`);
    }
  });

  it("detects a marker split across chunks", () => {
    expect(run(["Look at the machines.\n[PHA", "SE:fa", "cts]"], "context")).toBeNull();
    expect(run(["text [", "PHASE:theory", "]"], "facts")).toBeNull();
  });

  it("detects a split marker after a long chunk", () => {
    expect(run(["x".repeat(10_000) + "\n[PHASE:rea", "ding]"], "reading")).toBeNull();
  });

  it("still marks a code-only reply", () => {
    expect(run(["```oc\noc get machines -n openshift-machine-api\n```"], "facts")).toBe(
      "\n[PHASE:facts]",
    );
  });

  it("marks an empty reply", () => {
    expect(run([], "theory")).toBe("\n[PHASE:theory]");
  });

  it("emits nothing for a phase outside the known set", () => {
    expect(run(["no marker"], "bogus" as InvestigationPhase)).toBeNull();
    expect(run(["no marker"], undefined as unknown as InvestigationPhase)).toBeNull();
  });
});
