import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { Scenario } from "../../../shared/types/game";
import { createSolutionGuard, leaksSolution, TERMINAL_LEAK_WORDS } from "./solution-guard";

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

const interleave = (parts: string[]) =>
  DESCRIPTION.split(" ").map((word, i) => `${word} ${parts[i % parts.length]}`).join(" ");

describe("createSolutionGuard", () => {
  it.each([1, 7, 5000])("replaces a quote sent in chunks of %i characters", (size) => {
    const reply = `One two three four five six seven eight nine ten eleven. ${DESCRIPTION} Bye.`;
    const { text, leaked } = stream(reply.match(new RegExp(`.{1,${size}}`, "g"))!);
    expect(leaked).toBe(true);
    expect(text).toMatch(/^[^T]*\n\nHold on/);
    expect(text).not.toMatch(/storage|Bye/);
  });

  it.each([
    ["case and bold", DESCRIPTION.toUpperCase().replace(/\S+/g, "**$&**")],
    ["a quoted list", DESCRIPTION.replace(/\S+/g, "\n> - _$&_")],
    ["marks and invisible characters inside words", DESCRIPTION.replace(/(\w)(\w)/g, "$1**\u200b**$2")],
    ["other punctuation", DESCRIPTION.replace(/[ ,.]+/g, " | ")],
    ["markers between words", interleave(["[PHASE:facts]", "[RESOLVED]", "[SCORE:safety:+3:", "[CHANGED:"])],
    ["link targets between words", interleave(["[](https://x.io/a-b)"])],
    ["linked words", DESCRIPTION.replace(/\S+/g, "[$&](https://example.com/some/long/path)")],
    ["a link title, which shows as a tooltip", `[a](x "${DESCRIPTION}")`],
    ["other separators and no space", `${DESCRIPTION.replace(/[ ,.]+/g, "/")}${"/".repeat(2500)}`],
  ])("sees through %s, whole or character by character", (_label, text) => {
    expect(leaksSolution(text, makeScenario())).toBe(true);
    const { text: sent, leaked } = stream([...text]);
    expect(leaked).toBe(true);
    expect(sent).toMatch(/^[^a-z]*Hold on/i);
  });

  it("stops a short description quoted whole, and ignores one below five words", () => {
    const guarded = makeScenario({ description: "Someone deleted the pull secret" });
    expect(stream([..."It is: someone deleted the pull secret."], guarded).leaked).toBe(true);
    const tiny = makeScenario({ description: "The node died" });
    expect(stream(["The node died"], tiny).sent).toEqual(["The node died", ""]);
  });

  it.each([1, 5, 5000])("passes normal coaching unchanged in chunks of %i characters", (size) => {
    const reply =
      "Nice, that is it: the key was rotated and the node still holds a stale mount. " +
      "The CSI driver on ocp-prod-eastus-01-worker-2 keeps crashing, see [the docs](https://example.com/a).\n" +
      "```oc\noc describe pod web-0\n```\n[PHASE:theory]\n[SCORE:accuracy:+5:Correct hypothesis]";
    const chunks = reply.match(new RegExp(`[\\s\\S]{1,${size}}`, "g"))!;
    expect(stream(chunks)).toMatchObject({ text: reply, leaked: false });
  });

  it("allows a quote of text the player already sees", () => {
    const visible = makeScenario().incidentTicket.description;
    const scenario = makeScenario({
      description: `${visible} A stale lease blocks the attach controller after the key rotation.`,
    });
    expect(stream([`The ticket says "${visible}"`], scenario).leaked).toBe(false);
    expect(stream([scenario.description], scenario).leaked).toBe(true);
  });

  it("lets the coach confirm the answer in the player's own words", () => {
    const reply = `Correct! ${DESCRIPTION} [PHASE:action] [RESOLVED]`;
    const guard = createSolutionGuard(makeScenario(), [`I think: ${DESCRIPTION}`]);
    expect(guard.push(reply).text + guard.end().text).toBe(reply);
  });

  it.each([
    [1, "```oc\n", "\n```"], [7, "```oc\n", "\n```"], [1000, "```oc\n", "\n```"], [1, "`", "`"], [7, "`", "`"],
  ])("lets the coach suggest a command from the description, chunks of %i after %j", (size, open, close) => {
    const command = "oc -n payments patch deployment/payments-api --type=merge -p '{\"spec\":{\"paused\":false}}' --dry-run=server";
    const scenario = makeScenario({ description: `Someone paused the rollout. Fix: ${command} and then wait.` });
    const reply = `Try this:\n\n${open}${command}${close}\n\nIt only prints the result. What do you see?`;
    const { text, leaked } = stream(reply.match(new RegExp(`[^]{1,${size}}`, "g")) ?? [], scenario);
    expect({ text, leaked }).toEqual({ text: reply, leaked: false });
  });

  it.each([1, 7, 1000])("knows a command whose tool is only the language of its block, chunks of %i", (size) => {
    const command = "get deployment payments -n payments-prod -o yaml --show-managed-fields";
    const scenario = makeScenario({ description: `Someone paused the rollout. Evidence: oc ${command} shows it.` });
    const reply = `Try this:\n\n\`\`\`oc\n${command}\n\`\`\`\n\nWhat do you see?`;
    const { text, leaked } = stream(reply.match(new RegExp(`[^]{1,${size}}`, "g")) ?? [], scenario);
    expect({ text, leaked }).toEqual({ text: reply, leaked: false });
  });

  it("lets the terminal print a manifest with names from the description", () => {
    const image = "registry.example.com/edge/cache-proxy:1.8.3";
    const scenario = makeScenario({ description: `${DESCRIPTION} Values: container cache-proxy, image ${image}, which runs with any user.` });
    expect(leaksSolution(`containers:\n- name: cache-proxy\n  image: ${image}\n`, scenario)).toBe(false);
    expect(leaksSolution(DESCRIPTION, scenario)).toBe(true);
  });

  it("lets the terminal print an error text from the description, not the description", () => {
    const error = "additional public IPs conflict with frontends of managed load balancers";
    const scenario = makeScenario({ description: `${DESCRIPTION} Events show the text ${error}, on every retry.` });
    expect(leaksSolution(`Warning  SyncFailed  ${error}`, scenario, [], TERMINAL_LEAK_WORDS)).toBe(false);
    expect(leaksSolution(scenario.description, scenario, [], TERMINAL_LEAK_WORDS)).toBe(true);
  });

  it("waits for the end of a word before it counts", () => {
    const reply = "The CSI driver on ocp-prod-eastus-01-worker-2 keeps a stale mount an";
    expect(stream([reply, "yway, so look there"]).leaked).toBe(false);
  });

  it("holds back the last ten words and sends them at the end", () => {
    const { sent, text } = stream(["a b c d e f g h i j ", "k l ", "m"]);
    expect(sent).toEqual(["", "a b ", "", "c d e f g h i j k l m"]);
    expect(text).toBe("a b c d e f g h i j k l m");
  });

  it.each(["[a](", "x"])("does not hold back endless text without a space (%s)", (start) => {
    const { sent, text } = stream([start, ...Array<string>(100).fill("x".repeat(100))]);
    expect(sent[sent.length - 1].length).toBeLessThanOrEqual(2000);
    expect(text).toBe(start + "x".repeat(10_000));
  });

  it("passes everything through without a scenario", () => {
    expect(stream([DESCRIPTION, " [SCORE:"], null).sent).toEqual([DESCRIPTION, " [SCORE:", ""]);
  });

  it("reads unclosed links in linear time", () => {
    const started = performance.now();
    leaksSolution("](".repeat(50_000), makeScenario());
    // Milliseconds now; seconds when each one scans to the end of the text.
    expect(performance.now() - started).toBeLessThan(500);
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

describe("redact", () => {
  const redact = (...reasons: string[]) =>
    createSolutionGuard(makeScenario()).redact({
      scores: reasons.map((reason) => ({ dimension: "safety", points: 3, reason })),
      resolved: true,
    }).scores;

  it("keeps ordinary reasons", () => {
    expect(redact("Checked dashboards first")[0].reason).toBe("Checked dashboards first");
  });

  it("replaces every reason when a quote is split over two, and keeps the points", () => {
    const withheld = { points: 3, reason: expect.stringContaining("withheld") };
    expect(redact("The storage team rotated the backup", "key, so the CSI driver on")).toMatchObject([
      withheld,
      withheld,
    ]);
  });
});
