import { describe, expect, it } from "vitest";
import { closesTooEarly, NO_DASHBOARD_PENALTY, resolutionBonuses } from "./resolutionBonus";
import { computeScore, scoreToGrade, validateScoringEvents, type ScoringEvent } from "@shared/types/scoring";
import type { ChatMessage, InvestigationPhase } from "@shared/types/chat";
import type { TerminalEntry } from "@shared/types/terminal";

const FIX = "oc delete machine m-2 -n openshift-machine-api";
const PHASES: InvestigationPhase[] = ["reading", "facts", "action"];

const entries = (...commands: string[]): TerminalEntry[] =>
  commands.map((command, index) => ({
    id: String(index), command, output: "", timestamp: index, exitCode: 0, type: "oc",
  }));

const event = (type: ScoringEvent["type"], dimension: ScoringEvent["dimension"], points: number): ScoringEvent => ({
  type, dimension, points, reason: "", timestamp: 0,
});

const bonusesFor = (
  terminalEntries: TerminalEntry[],
  scoringEvents: ScoringEvent[] = [],
  phaseHistory = PHASES,
  messages: ChatMessage[] = [],
) => resolutionBonuses({ messages, terminalEntries, scoringEvents, phaseHistory });

const efficiency = (terminalEntries: TerminalEntry[]) =>
  bonusesFor(terminalEntries).find((bonus) => bonus.dimension === "efficiency");

describe("resolutionBonuses", () => {
  it("rewards the cause, the phases, the safety and the short path of a clean game", () => {
    const bonuses = bonusesFor(entries("oc get machines", FIX));
    expect(bonuses.map(({ dimension, points }) => [dimension, points])).toEqual([
      ["accuracy", 20], ["documentation", 15], ["safety", 20], ["efficiency", 15],
    ]);
    expect(validateScoringEvents(bonuses).ok).toBe(true);
  });

  it("pays no phase bonus for skipped phases and no safety bonus after a safety penalty", () => {
    const dimensions = (...args: Parameters<typeof bonusesFor>) =>
      bonusesFor(...args).map((bonus) => bonus.dimension);
    expect(dimensions(entries(FIX), [], ["reading", "action"])).not.toContain("documentation");
    expect(dimensions(entries(FIX), [event("penalty", "safety", 5)])).not.toContain("safety");
    expect(dimensions(entries(FIX), [event("penalty", "efficiency", 1)])).toContain("safety");
  });

  it("keeps the safety bonus after one point of penalty, not after two", () => {
    const point = event("penalty", "safety", 1);
    const dimensions = (scoring: ScoringEvent[]) => bonusesFor(entries(FIX), scoring).map((bonus) => bonus.dimension);
    expect(dimensions([point])).toContain("safety");
    expect(dimensions([point, point])).not.toContain("safety");
    expect(dimensions([event("penalty", "safety", 2)])).not.toContain("safety");
  });

  // Mentor and Dashboard scores of real short correct games without a single penalty. The last one used to end at 69 (D).
  it.each([
    ["OpenShift", [4, 12, 4, 5], 88, 73],
    ["AKS", [5, 13, 3, 13], 88, 73],
    ["sparsely scored", [2, 5, 2, 8], 84, 69],
  ])("gives a short correct %s game a B", (_name, [eff, safe, doc, acc], total, withoutPhases) => {
    const mentor = [
      event("bonus", "efficiency", eff), event("bonus", "safety", safe),
      event("bonus", "documentation", doc), event("bonus", "accuracy", acc),
    ];
    const score = (phases: InvestigationPhase[]) =>
      computeScore([...mentor, ...bonusesFor(entries("oc get machines", FIX), mentor, phases)]).total;
    expect(score(PHASES)).toBe(total);
    expect(scoreToGrade(total)).toBe("B");
    expect(score(["reading", "action"])).toBe(withoutPhases);
  });

  it("charges a skipped dashboard once, so a short correct game keeps its B", () => {
    // Recorded from a real game: two commands, no dashboard. It used to end at 57 (F).
    const events = [
      event("bonus", "documentation", 2), event("bonus", "efficiency", 3),
      event("bonus", "accuracy", 7), event("bonus", "safety", 2),
      { ...event("penalty", "safety", 5), reason: NO_DASHBOARD_PENALTY },
    ];
    const total = computeScore([...events, ...bonusesFor(entries("oc get machines", FIX), events)]).total;
    expect(total).toBe(80);
  });

  it("counts a repeated fix but not a repeated read", () => {
    const bonus = efficiency(entries("oc get machines", "oc get machines", FIX, ` ${FIX} `));
    expect(bonus).toMatchObject({ type: "bonus", dimension: "efficiency", points: 15 });
    expect(bonus?.reason).toBe("Resolved with 3 commands, not counting repeated checks");
  });

  it("gives less for a longer path and no efficiency for a long one", () => {
    const many = (n: number) =>
      entries(FIX, ...Array.from({ length: n - 1 }, (_, i) => `oc get pod p${i}`));
    expect(efficiency(many(5))?.points).toBe(15);
    expect(efficiency(many(6))?.points).toBe(5);
    expect(efficiency(many(6))?.reason).toMatch(/^Resolved with 6 commands.*\+15 for 5 or fewer/);
    expect(efficiency(many(10))?.points).toBe(5);
    expect(efficiency(many(11))).toBeUndefined();
    expect(bonusesFor(many(11)).map((bonus) => bonus.dimension)).toContain("accuracy");
  });

  it("gives nothing without a successful state-changing command", () => {
    expect(bonusesFor([])).toEqual([]);
    expect(bonusesFor(entries("oc get machines -A", "oc whoami"))).toEqual([]);
    for (const notAFix of ["oc get machines -w", "oc adm top nodes", "oc status", "oc gte pods"]) {
      expect(bonusesFor(entries(notAFix))).toEqual([]);
    }
    const [failed] = entries(FIX);
    expect(bonusesFor([{ ...failed, exitCode: 1 }])).toEqual([]);
    expect(bonusesFor([{ ...failed, mode: "refused" }])).toEqual([]);
  });

  it("pays the bonuses for a fix made with the Azure CLI", () => {
    const fix = "az resource update --ids /subscriptions/s/gadgets/demo --set properties.color=blue";
    expect(bonusesFor(entries("oc get nodes", fix)).map(({ points }) => points)).toEqual([20, 15, 20, 15]);
  });

  it("pays the bonuses when another team made the fix, but not on the player's word", () => {
    const reply = (role: ChatMessage["role"]): ChatMessage[] => [
      { id: "1", role, content: "Done. [CHANGED:the share is 200 GiB]", timestamp: 0 },
    ];
    expect(bonusesFor(entries("oc get nodes"), [], PHASES, reply("assistant"))).toHaveLength(4);
    expect(bonusesFor(entries("oc get nodes"), [], PHASES, reply("user"))).toEqual([]);
  });

  it("does not count refused commands", () => {
    const [fix, read, refused] = entries(FIX, "oc get machines", "oc get nodes");
    const bonus = efficiency([fix, read, { ...refused, mode: "refused" }]);
    expect(bonus?.reason).toContain("Resolved with 2 commands");
  });

  it("counts a fix run through a node shell or an admin verb", () => {
    for (const fix of [
      "oc debug node/worker-1 -- chroot /host chmod 644 /etc/kubernetes/kubelet.conf",
      "oc adm certificate approve csr-abc",
    ]) {
      expect(efficiency(entries("oc get nodes", fix))?.points).toBe(15);
    }
  });
});

describe("closesTooEarly", () => {
  const game = (...commands: string[]) => ({ messages: [], terminalEntries: entries(...commands) });

  it.each([
    "Is it the quota? [RESOLVED]",
    "**What does it print?** [RESOLVED]",
    "Ask them: «which rule?» [RESOLVED]",
    "“Which rule?” [RESOLVED]",
    "„Welche Regel?“ [RESOLVED]",
    "原因は何ですか？次に確認してください。 [RESOLVED]",
    "Run this:\n~~~oc\noc get nodes\n~~~\n[RESOLVED]",
  ])("goes on after `%s` while nothing was changed", (reply) => {
    expect(closesTooEarly(reply, game("oc get nodes"))).toBe(true);
  });

  it("closes on a plain confirmation, and on a question after the fix", () => {
    expect(closesTooEarly("The rule is back: see https://example.com/?q=a. [RESOLVED]", game("oc get nodes"))).toBe(false);
    expect(closesTooEarly("Fixed. Want a last look? [RESOLVED]", game(FIX))).toBe(false);
  });
});
