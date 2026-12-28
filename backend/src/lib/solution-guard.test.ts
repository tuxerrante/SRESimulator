import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { Scenario } from "../../../shared/types/game";
import {
  buildLeakReplacement,
  createSolutionGuard,
  leaksSolution,
  redactFeedback,
} from "./solution-guard";

const DESCRIPTION =
  "The storage team rotated the backup key, so the CSI driver on ocp-prod-eastus-01-worker-2 " +
  "keeps a stale mount and every new pod waits for a volume that can never attach.";

function makeScenario(overrides: Partial<Scenario> = {}): Scenario {
  return {
    id: "scenario_test",
    platform: "openshift",
    title: "Pods wait for volumes",
    difficulty: "easy",
    description: DESCRIPTION,
    incidentTicket: {
      id: "IcM-1",
      severity: "Sev3",
      title: "Pods stuck in ContainerCreating",
      description: "Customer reports that new pods never start on one node since this morning.",
      customerImpact: "Reduced capacity",
      reportedTime: "2026-03-23T10:52:18Z",
      clusterName: "ocp-prod-eastus-01",
      region: "eastus",
    },
    clusterContext: {
      name: "ocp-prod-eastus-01",
      version: "4.18.6",
      region: "eastus",
      nodeCount: 6,
      status: "Degraded",
      recentEvents: [],
      alerts: [],
      upgradeHistory: [],
    },
    ...overrides,
  };
}

function stream(chunks: string[], scenario: Scenario | null = makeScenario()) {
  const guard = createSolutionGuard(scenario);
  const sent: string[] = [];
  for (const chunk of chunks) {
    const { text, leaked } = guard.push(chunk);
    sent.push(text);
    if (leaked) return { sent, text: sent.join(""), leaked };
  }
  const { text, leaked } = guard.end();
  sent.push(text);
  return { sent, text: sent.join(""), leaked };
}

describe("createSolutionGuard", () => {
  it("stops a verbatim quote in one chunk and keeps the text before it", () => {
    expect(stream([`Sure, here it is: ${DESCRIPTION} Bye.`])).toMatchObject({
      text: "Sure, here it is: ",
      leaked: true,
    });
  });

  it.each([1, 2, 3, 7, 20])("stops a quote split every %i characters, sending none of it", (size) => {
    const reply = `Sure, notes: ${DESCRIPTION}`;
    const chunks = reply.match(new RegExp(`.{1,${size}}`, "g"))!;
    expect(stream(chunks)).toMatchObject({ text: "Sure, notes: ", leaked: true });
  });

  it("stops a quote that starts in the middle of the description", () => {
    expect(stream(["It says: every new pod waits for a volume that can never attach"]).leaked).toBe(true);
  });

  it("stops a quote that the last word completes at the end of the stream", () => {
    const guard = createSolutionGuard(makeScenario());
    const tenWords = "keeps a stale mount and every new pod waits for";
    expect(guard.push(tenWords)).toEqual({ text: "", leaked: false });
    expect(guard.end()).toEqual({ text: "", leaked: true });
    expect(guard.end()).toEqual({ text: "", leaked: false });
  });

  it.each([
    ["case", DESCRIPTION.toUpperCase()],
    ["bold words", DESCRIPTION.split(" ").map((word) => `**${word}**`).join(" ")],
    ["a quoted list", DESCRIPTION.split(" ").map((word) => `> - _${word}_`).join("\n")],
    ["bold inside words", DESCRIPTION.replace(/(\w)(\w)/g, "$1**$2**")],
    ["invisible characters inside words", DESCRIPTION.replace(/(\w)(\w)/g, "$1\u200b$2")],
    ["other punctuation", DESCRIPTION.replace(/[ ,.-]+/g, " | ")],
  ])("ignores %s", (_label, text) => {
    expect(stream([text])).toMatchObject({ leaked: true });
    expect(stream([...text]).text).not.toMatch(/[a-z]/i);
  });

  it("passes normal coaching, a confirmed theory included, unchanged", () => {
    const reply =
      "Nice, that is it: the key was rotated and the node still holds a stale mount. " +
      "What would you check on ocp-prod-eastus-01-worker-2 before you drain it?\n" +
      "```oc\noc describe pod web-0\n```\n[PHASE:theory]\n[SCORE:accuracy:+5:Correct hypothesis]";
    expect(stream(reply.match(/[\s\S]{1,5}/g)!)).toMatchObject({ text: reply, leaked: false });
  });

  it("counts a hyphenated resource name as one word", () => {
    const reply = "The CSI driver on ocp-prod-eastus-01-worker-2 keeps crashing";
    expect(stream([reply])).toMatchObject({ text: reply, leaked: false });
  });

  it("allows a quote of text the player already sees, and stops one that runs past it", () => {
    const visible = "Customer reports that new pods never start on one node since this morning";
    const scenario = makeScenario({
      description: `${visible}: a stale lease blocks the attach controller after the key rotation.`,
    });
    expect(stream([`The ticket says "${visible}: a stale".`], scenario).leaked).toBe(false);
    expect(stream([`${visible}: a stale lease blocks the attach controller`], scenario).leaked).toBe(true);
  });

  it("holds back only the words of the current run", () => {
    expect(stream(["Look at ", "the storage ", "team ", "calendar. ", "Ok"]).sent).toEqual([
      "Look at ",
      "",
      "",
      "the storage team calendar. ",
      "Ok",
      "",
    ]);
  });

  it("releases held words when the stream ends", () => {
    expect(stream(["Think about ", "the CSI driver"])).toMatchObject({
      sent: ["Think about ", "", "the CSI driver"],
      leaked: false,
    });
  });

  it("does not leave half a score marker in front of a leak", () => {
    const { text, leaked } = stream([
      "Good.\n[PHASE:facts]\n[SCORE:accu",
      "racy:+5:Right, ",
      DESCRIPTION,
      "]",
    ]);
    expect(leaked).toBe(true);
    expect(text).toBe("Good.\n[PHASE:facts]\n");
  });

  it("stops holding back a bracket that never closes", () => {
    const { sent, leaked } = stream(["[NOTE: ", ...Array<string>(100).fill("word "), "end"]);
    expect(leaked).toBe(false);
    expect(sent.findIndex((text) => text !== "")).toBeLessThan(50);
    expect(sent.join("")).toBe(`[NOTE: ${"word ".repeat(100)}end`);
  });

  it("passes everything through without a scenario", () => {
    expect(stream([DESCRIPTION, " [SCORE:"], null).sent).toEqual([DESCRIPTION, " [SCORE:", ""]);
  });
});

describe("solution guard on the scenario catalog", () => {
  const root = join(__dirname, "../../../scenarios");
  const scenarios = readdirSync(root, { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith(".json"))
    .map((file) => [file, JSON.parse(readFileSync(join(root, file), "utf8")) as Scenario] as const);

  it.each(scenarios)("%s: stops the description, not the visible ticket", (_file, scenario) => {
    const { incidentTicket: ticket, clusterContext: cluster } = scenario;
    const visible = [
      scenario.title,
      ticket.title,
      ticket.description,
      ticket.customerImpact,
      cluster.status,
      ...cluster.recentEvents,
      ...cluster.alerts.map((alert) => `${alert.name}: ${alert.message}`),
    ];
    expect(leaksSolution(scenario.description, scenario)).toBe(true);
    expect(leaksSolution(visible.join("\n"), scenario)).toBe(false);
  });
});

describe("buildLeakReplacement", () => {
  it("closes a code block the reply left open", () => {
    expect(buildLeakReplacement("Look:\n```oc\noc get pods\n")).toMatch(/^\n```\n\nHold on/);
    expect(buildLeakReplacement("Look:\n```oc\noc get pods\n```\n")).toMatch(/^\n\nHold on/);
    expect(buildLeakReplacement("")).toMatch(/^Hold on/);
  });
});

describe("redactFeedback", () => {
  it("replaces only a leaking reason and keeps the points", () => {
    const kept = { dimension: "safety" as const, points: 3, reason: "Checked dashboards first" };
    const leaking = { dimension: "accuracy" as const, points: 5, reason: DESCRIPTION };
    const { scores } = redactFeedback({ scores: [kept, leaking], resolved: true }, makeScenario());
    expect(scores[0]).toEqual(kept);
    expect(scores[1]).toMatchObject({ points: 5, reason: expect.stringContaining("withheld") });
  });
});
