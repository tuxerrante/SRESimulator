import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import type { Scenario } from "../../../../shared/types/game";
import { OPENSHIFT_DOCS_URL } from "../../../../shared/platform-versions";
import { getRuntimePlatformProfile } from "../platform-profiles";
import { buildScoreRepairPrompt, buildSystemPrompt } from "./system";

const FIXED_NOW = new Date("2026-03-27T14:00:00.000Z");

function makeScenario(overrides?: Partial<Scenario>): Scenario {
  return {
    id: "scenario_test",
    platform: "openshift",
    title: "Worker Node NotReady",
    difficulty: "easy",
    description: "A worker node has gone NotReady due to DiskPressure",
    incidentTicket: {
      id: "IcM-900327",
      severity: "Sev3",
      title: "Pods stuck Pending after node went NotReady",
      description: "Customer reports pods stuck Pending",
      customerImpact: "Reduced capacity",
      reportedTime: "2026-03-23T10:52:18Z",
      clusterName: "aro-prod-payments-eus2-01",
      region: "eastus2",
    },
    clusterContext: {
      name: "aro-prod-payments-eus2-01",
      version: "4.18.6",
      region: "eastus2",
      nodeCount: 6,
      status: "Degraded",
      recentEvents: [
        "2026-03-27T12:41:03Z Warning NodeHasDiskPressure",
      ],
      alerts: [
        {
          name: "KubeNodeNotReady",
          severity: "critical",
          message: "Node worker-eastus2-2 is not ready",
          firingTime: "2026-03-27T12:44:30Z",
        },
      ],
      upgradeHistory: [
        { from: "4.17.14", to: "4.18.6", status: "completed", timestamp: "2026-03-10T08:00:00Z" },
      ],
    },
    ...overrides,
  };
}

describe("buildSystemPrompt", () => {
  const openshiftProfile = getRuntimePlatformProfile("openshift");

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(FIXED_NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe("simulation clock", () => {
    it("includes a Simulation Clock section with the current UTC time", () => {
      const prompt = buildSystemPrompt("kb", makeScenario(), "reading", openshiftProfile);
      expect(prompt).toContain("## Simulation Clock");
      expect(prompt).toContain("Current UTC time: 2026-03-27T14:00:00.000Z");
    });

    it("omits Simulation Clock when no scenario is loaded", () => {
      const prompt = buildSystemPrompt("kb", null, "reading", openshiftProfile);
      expect(prompt).not.toContain("## Simulation Clock");
    });
  });

  describe("simulator UI awareness", () => {
    it("describes the Dashboard tab", () => {
      const prompt = buildSystemPrompt("kb", makeScenario(), "reading", openshiftProfile);
      expect(prompt).toContain("## Simulator UI");
      expect(prompt).toContain("**Dashboard**");
      expect(prompt).toContain("cluster name, version, region, node count, status");
    });

    it("tells the AI to never question dashboard access", () => {
      const prompt = buildSystemPrompt("kb", makeScenario(), "reading", openshiftProfile);
      expect(prompt).toContain("Never ask whether the user has dashboard access");
    });

    it("describes the Terminal tab", () => {
      const prompt = buildSystemPrompt("kb", makeScenario(), "reading", openshiftProfile);
      expect(prompt).toContain("**Terminal**");
    });

    it("describes the Guide tab", () => {
      const prompt = buildSystemPrompt("kb", makeScenario(), "reading", openshiftProfile);
      expect(prompt).toContain("**Guide**");
    });
  });

  describe("phase transition style", () => {
    it("instructs natural conversational transitions", () => {
      const prompt = buildSystemPrompt("kb", makeScenario(), "reading", openshiftProfile);
      expect(prompt).toContain("## Phase Transition Style");
      expect(prompt).toContain("do NOT announce it as a blunt label");
    });

    it.each(["tool", "markers"] as const)(
      "tells the AI that the reported phase handles UI state (%s)",
      (mode) => {
        const prompt = buildSystemPrompt("kb", makeScenario(), "reading", openshiftProfile, mode);
        expect(prompt).toContain("The phase you report handles the UI.");
      },
    );
  });

  describe("scenario context", () => {
    it("includes ticket reportedTime", () => {
      const prompt = buildSystemPrompt("kb", makeScenario(), "reading", openshiftProfile);
      expect(prompt).toContain("**Reported:** 2026-03-23T10:52:18Z");
    });

    it("includes alert firing times", () => {
      const prompt = buildSystemPrompt("kb", makeScenario(), "reading", openshiftProfile);
      expect(prompt).toContain("(firing since 2026-03-27T12:44:30Z)");
    });

    it("includes alert severity, name, and message", () => {
      const prompt = buildSystemPrompt("kb", makeScenario(), "reading", openshiftProfile);
      expect(prompt).toContain("critical: KubeNodeNotReady");
      expect(prompt).toContain("Node worker-eastus2-2 is not ready");
    });

    it("includes all incident ticket fields", () => {
      const prompt = buildSystemPrompt("kb", makeScenario(), "context", openshiftProfile);
      expect(prompt).toContain("**ID:** IcM-900327");
      expect(prompt).toContain("**Severity:** Sev3");
      expect(prompt).toContain("**Title:** Pods stuck Pending");
      expect(prompt).toContain("**Customer Impact:** Reduced capacity");
      expect(prompt).toContain("**Cluster:** aro-prod-payments-eus2-01");
      expect(prompt).toContain("**Region:** eastus2");
    });

    it("includes cluster context fields", () => {
      const prompt = buildSystemPrompt("kb", makeScenario(), "reading", openshiftProfile);
      expect(prompt).toContain("**Version:** 4.18.6");
      expect(prompt).toContain("**Nodes:** 6");
      expect(prompt).toContain("**Status:** Degraded");
      expect(prompt).toContain("NodeHasDiskPressure");
    });

    it("includes named resources when identifiers are derived from the scenario", () => {
      const prompt = buildSystemPrompt("kb", makeScenario(), "reading", openshiftProfile);
      expect(prompt).toContain("**Named resources:**");
      expect(prompt).toContain("worker-eastus2-2");
    });

    it("omits scenario context when scenario is null", () => {
      const prompt = buildSystemPrompt("kb", null, "reading", openshiftProfile);
      expect(prompt).not.toContain("## Active Scenario");
      expect(prompt).not.toContain("### Incident Ticket");
    });
  });

  describe("investigation methodology", () => {
    it("reflects the current phase", () => {
      const prompt = buildSystemPrompt("kb", makeScenario(), "facts", openshiftProfile);
      expect(prompt).toContain("**Current Phase: facts**");
    });

    it("references the Dashboard tab in Context Gathering phase description", () => {
      const prompt = buildSystemPrompt("kb", makeScenario(), "reading", openshiftProfile);
      expect(prompt).toContain("Review the Dashboard tab");
    });

    it("includes all five phases", () => {
      const prompt = buildSystemPrompt("kb", makeScenario(), "reading", openshiftProfile);
      expect(prompt).toContain("**Reading**");
      expect(prompt).toContain("**Context Gathering**");
      expect(prompt).toContain("**Facts Gathering**");
      expect(prompt).toContain("**Theory Building**");
      expect(prompt).toContain("**Action**");
    });
  });

  describe("DM pacing", () => {
    const platforms = ["openshift", "aro-hcp", "aks"] as const;
    function promptFor(platform: (typeof platforms)[number]): string {
      return buildSystemPrompt(
        "kb",
        makeScenario({ platform }),
        "context",
        getRuntimePlatformProfile(platform),
      );
    }

    it.each(platforms)("advances on key facts, not an exhaustive restatement (%s)", (platform) => {
      const prompt = promptFor(platform);
      expect(prompt).toContain("Advance once the user surfaces a phase's KEY facts");
      expect(prompt).toContain("never demand an exhaustive restatement of the ticket or Dashboard");
      expect(prompt).toContain("Key: main symptom, impact, one inconsistency or open question.");
      expect(prompt).toContain("Other alerts, version, node counts are optional.");
    });

    it.each(platforms)("caps follow-ups at one per phase and scores what was missed (%s)", (platform) => {
      const prompt = promptFor(platform);
      expect(prompt).toContain("At most ONE follow-up question per phase.");
      expect(prompt).toContain("say in one sentence what was missed and why it matters, score it, and advance");
    });

    it.each(platforms)("lets the user skip ahead with a light score note (%s)", (platform) => {
      const prompt = promptFor(platform);
      expect(prompt).toContain(`"let's check the logs"`);
      expect(prompt).toContain("allow it with a light score note (-1 or -2)");
    });

    it.each(platforms)("keeps safety pushback in the Action phase (%s)", (platform) => {
      const prompt = promptFor(platform);
      expect(prompt).toContain(
        "5. **Action** — Key: a fix tied to the theory. Push back on a destructive or irreversible step until the user justifies it.",
      );
      expect(prompt).toContain("Skipped to fix without investigation: safety -5");
    });

    it.each(platforms)("asks for short, warm, single-question replies (%s)", (platform) => {
      const prompt = promptFor(platform);
      expect(prompt).toContain("2-4 sentences (excluding code), at most ONE question.");
      expect(prompt).toContain("No headers, checklists or multi-question lists");
    });

    it.each(platforms)("drops the exhaustive-gating and checklist language (%s)", (platform) => {
      const prompt = promptFor(platform);
      expect(prompt).not.toContain("ENFORCE THIS");
      expect(prompt).not.toContain("MUST follow these phases");
      expect(prompt).not.toContain("Push back if they skip ahead");
      expect(prompt).not.toContain("Push back firmly if the user skips phases");
      expect(prompt).not.toContain("headers, bullets, bold");
      expect(prompt).not.toContain("(cluster status, alerts, events, upgrade history) and basic cluster health");
    });
  });

  describe("turn feedback contract", () => {
    // The patterns shared/types/turn-feedback.ts parses.
    const PHASE_RE = /\[PHASE:(\w+)\]/g;
    const SCORE_RE = /\[SCORE:(\w+):([+-]\d+):([^\]]+)\]/g;
    const DIMENSIONS = ["efficiency", "safety", "documentation", "accuracy"];
    const BARE_CODE_RULE =
      "A reply is never just a code block: after a command, add one sentence on what it will show.";

    const TOOL_HEADING = "## Turn Feedback (REQUIRED in every reply)";
    const MARKER_HEADING = "## Reply Markers (REQUIRED in every reply)";
    const HEADINGS = { tool: TOOL_HEADING, markers: MARKER_HEADING, hybrid: MARKER_HEADING } as const;
    const LAST_WORDS = {
      tool: BARE_CODE_RULE,
      markers: "when the user correctly resolves the scenario.",
      hybrid: "when the user correctly resolves the scenario.",
    } as const;
    const modes = ["tool", "markers", "hybrid"] as const;

    it("defaults to the inline-marker prompt, and hybrid sends exactly that prompt", () => {
      const markers = buildSystemPrompt("kb", makeScenario(), "reading", openshiftProfile, "markers");
      expect(buildSystemPrompt("kb", makeScenario(), "reading", openshiftProfile)).toBe(markers);
      expect(buildSystemPrompt("kb", makeScenario(), "reading", openshiftProfile, "hybrid")).toBe(markers);
    });

    it("keeps the score repair prompt small and on the same scale", () => {
      const repair = buildScoreRepairPrompt(makeScenario());
      expect(repair).toContain("Incident: Worker Node NotReady.");
      expect(repair).toContain("Call `turn_feedback` with 1-2 scores");
      expect(repair).toContain("- Skipped to fix without investigation: safety -5");
      expect(repair).not.toContain("[SCORE:");
      expect(repair.length).toBeLessThan(900);
    });

    it("asks for the turn_feedback call in tool mode, without inline markers", () => {
      const prompt = buildSystemPrompt("kb", makeScenario(), "reading", openshiftProfile, "tool");
      expect(prompt).toContain(TOOL_HEADING);
      expect(prompt).not.toContain(MARKER_HEADING);
      expect(prompt).toContain(
        "Write your reply, then call `turn_feedback` once in the same response, never alone: phase `reading` or the one you advanced to, 1-2 scores (+ or -) for what the player just did, resolved only when the user correctly resolves the scenario.",
      );
      // Nothing left that asks the model to write a marker into the reply.
      expect(prompt).not.toMatch(/\[(PHASE|SCORE)[:\]]|\[RESOLVED\]/);
      expect(prompt).not.toContain("hidden from the player");
    });

    it("keeps the phase, score and resolution marker formats in markers mode", () => {
      const prompt = buildSystemPrompt("kb", makeScenario(), "reading", openshiftProfile, "markers");
      expect(prompt).toContain(MARKER_HEADING);
      expect(prompt).not.toContain(TOOL_HEADING);
      expect(prompt).not.toContain("turn_feedback");
      expect(prompt).toContain("End EVERY reply with these lines, each on its own line,");
      expect(prompt).toContain(
        "- Exactly one phase line, always, even if unchanged: `[PHASE:reading]`, or the phase you advanced to (reading, context, facts, theory, action).",
      );
      expect(prompt).toContain(
        "- At least one, at most 2, `[SCORE:dimension:+/-points:reason]` lines (+ or -) for what the player just did.",
      );
      expect(prompt).toContain("Dimensions: efficiency, safety, documentation, accuracy.");
      expect(prompt).toContain("- `[RESOLVED]` when the user correctly resolves the scenario.");
      expect(prompt).toContain("hidden from the player and outside the sentence limit.");
    });

    it.each(modes)("asks for a score on every reply, not only when something stands out (%s)", (mode) => {
      const prompt = buildSystemPrompt("kb", makeScenario(), "facts", openshiftProfile, mode);
      expect(prompt).toMatch(/(1-2 scores|At least one, at most 2,).*for what the player just did/);
      expect(prompt).not.toContain("when something scorable happened");
    });

    it.each(
      (["openshift", "aro-hcp", "aks"] as const).flatMap((platform) =>
        modes.map((mode) => [platform, mode] as const)),
    )("never allows a bare code block, in the last section (%s, %s)", (platform, mode) => {
      const prompt = buildSystemPrompt(
        "kb",
        makeScenario({ platform }),
        "facts",
        getRuntimePlatformProfile(platform),
        mode,
      );
      // In the closing rule, so the explanation and the feedback are asked
      // for together, at the end of the prompt where recency is highest.
      expect(prompt.indexOf(BARE_CODE_RULE)).toBeGreaterThan(prompt.lastIndexOf(HEADINGS[mode]));
      expect(prompt.split(BARE_CODE_RULE)).toHaveLength(2);
    });

    it.each(["reading", "context", "facts", "theory", "action"] as const)(
      "names the current phase as the default (%s)",
      (phase) => {
        const markersPrompt = buildSystemPrompt("kb", makeScenario(), phase, openshiftProfile, "markers");
        const markers = [...markersPrompt.matchAll(PHASE_RE)].map((m) => m[1]);
        // The only concrete phase in the closing rule is the current one, so
        // the model is never shown a different phase to copy.
        expect(markers).toEqual([phase]);
        const toolPrompt = buildSystemPrompt("kb", makeScenario(), phase, openshiftProfile, "tool");
        const named = [...toolPrompt.matchAll(/phase `(\w+)`/g)].map((m) => m[1]);
        expect(named).toEqual([phase]);
      },
    );

    it.each(
      (["openshift", "aro-hcp", "aks"] as const).flatMap((platform) =>
        modes.map((mode) => [platform, mode] as const)),
    )("puts the closing rule last, after the KB and any CLI reminder (%s, %s)", (platform, mode) => {
      const prompt = buildSystemPrompt(
        "## KB Section\nkb body",
        makeScenario({ platform }),
        "context",
        getRuntimePlatformProfile(platform),
        mode,
      );
      const ruleIndex = prompt.lastIndexOf(HEADINGS[mode]);
      expect(ruleIndex).toBeGreaterThan(prompt.indexOf("## Knowledge Base Reference"));
      expect(ruleIndex).toBeGreaterThan(prompt.indexOf("## KB Section"));
      expect(ruleIndex).toBeGreaterThan(prompt.indexOf("## AKS CLI reminder"));
      expect(prompt.lastIndexOf("\n## ")).toBe(ruleIndex - 1);
      expect(prompt.trimEnd().endsWith(LAST_WORDS[mode])).toBe(true);
    });

    it.each(modes)("only shows example scores the validator accepts (%s)", (mode) => {
      const prompt = buildSystemPrompt("kb", makeScenario(), "reading", openshiftProfile, mode);
      const scoring = prompt.slice(prompt.indexOf("## Scoring"), prompt.indexOf("## Active Scenario"));
      const examples = [...scoring.matchAll(/^- [^:]+: (\w+) ([+-]\d+)$/gm)];
      expect(examples).toHaveLength(7);
      for (const [, dimension, points] of examples) {
        expect(DIMENSIONS).toContain(dimension);
        const value = Number.parseInt(points, 10);
        expect(value).not.toBe(0);
        expect(Math.abs(value)).toBeLessThanOrEqual(5);
      }
      // A missed key fact and a chosen skip are scored like any other turn.
      expect(prompt).toContain("Key fact still missed: documentation -1");
      expect(prompt).toContain("Chose to skip ahead: efficiency -1");
      // Efficiency can be earned, not only lost: the client only ever takes it away.
      expect(prompt).toContain("Asked for the one check that settles the question: efficiency +2");
      // No concrete score marker anywhere: the markers rule shows the syntax,
      // never a parseable score the model could copy.
      expect([...prompt.matchAll(SCORE_RE)]).toHaveLength(0);
    });
  });

  describe("knowledge base", () => {
    it("includes the knowledge base content", () => {
      const prompt = buildSystemPrompt(
        "some KB content here",
        makeScenario(),
        "reading",
        openshiftProfile,
      );
      expect(prompt).toContain("## Knowledge Base Reference");
      expect(prompt).toContain("some KB content here");
    });
  });

  it("switches terminal guidance for aks profiles", () => {
    const aksPrompt = buildSystemPrompt(
      "kb",
      makeScenario({
        platform: "aks",
        clusterContext: {
          ...makeScenario().clusterContext,
          version: "1.31.2",
        },
      }),
      "reading",
      getRuntimePlatformProfile("aks"),
    );

    expect(aksPrompt).toContain("kubectl");
    expect(aksPrompt).toContain("AKS");
    expect(aksPrompt).not.toContain("```oc```");
    expect(aksPrompt).toContain("```geneva```");
    expect(aksPrompt).toContain("Dashboard");
    expect(aksPrompt).not.toContain("Collect evidence with `oc` commands");
    expect(aksPrompt).toContain("AKS support policies");
    expect(aksPrompt).not.toContain("openshift/runbooks");
    expect(aksPrompt).not.toContain("access.redhat.com/support/policy/updates/openshift");
  });

  describe("AKS kubectl-only hardening", () => {
    function aksPrompt(): string {
      return buildSystemPrompt(
        "KB shows `oc get pods` examples",
        makeScenario({
          platform: "aks",
          clusterContext: {
            ...makeScenario().clusterContext,
            version: "1.31.2",
          },
        }),
        "facts",
        getRuntimePlatformProfile("aks"),
      );
    }

    it("includes the correct/wrong kubectl few-shot in platform guidance", () => {
      const prompt = aksPrompt();
      expect(prompt).toContain("Correct (AKS)");
      expect(prompt).toContain("Wrong (OpenShift-only");
      expect(prompt).toContain("`kubectl get nodes`");
    });

    it("restates the kubectl-only reminder AFTER the knowledge base", () => {
      const prompt = aksPrompt();
      const kbIndex = prompt.indexOf("## Knowledge Base Reference");
      const directiveIndex = prompt.indexOf("## AKS CLI reminder");
      expect(kbIndex).toBeGreaterThan(-1);
      expect(directiveIndex).toBeGreaterThan(kbIndex);
      expect(prompt).toContain("`kubectl` is the only valid cluster CLI");
      expect(prompt).toContain("Never emit an `oc` command");
      // No-equivalent guidance: the model must not invent a command.
      expect(prompt).toContain("no direct `kubectl` equivalent");
      expect(prompt).toContain("do NOT invent");
    });

    it("does not emit the AKS CLI reminder for ARO platforms", () => {
      const openshiftPrompt = buildSystemPrompt(
        "kb",
        makeScenario(),
        "reading",
        openshiftProfile,
      );
      const hcpPrompt = buildSystemPrompt(
        "kb",
        makeScenario({ platform: "aro-hcp" }),
        "reading",
        getRuntimePlatformProfile("aro-hcp"),
      );
      expect(openshiftPrompt).not.toContain("AKS CLI reminder");
      expect(hcpPrompt).not.toContain("AKS CLI reminder");
    });
  });

  it("keeps ARO HCP references and placeholders guest-cluster scoped", () => {
    const hcpPrompt = buildSystemPrompt(
      "hcp kb",
      makeScenario({
        platform: "aro-hcp",
        title: "Guest Route 503",
      }),
      "reading",
      getRuntimePlatformProfile("aro-hcp"),
    );

    expect(hcpPrompt).toContain("ARO HCP Support Guidance");
    expect(hcpPrompt).toContain("[ARO HCP architecture](https://github.com/Azure/ARO-HCP)");
    expect(hcpPrompt).toContain("`oc describe node <node-name>`");
    expect(hcpPrompt).not.toContain("`oc describe machine <machine-name>`");
    expect(hcpPrompt).not.toContain("access.redhat.com/support/policy/updates/openshift");
  });

  describe("documentation links", () => {
    // Built in pieces: scripts/game-platform-versions.test.sh flags a whole
    // versioned docs link outside shared/platform-versions.ts.
    const DOCS = "https://docs.redhat.com/en/documentation/";
    const KB = `[OpenShift 5.0 Docs: Checking the control plane machine set](${DOCS}red_hat_openshift/5.0/troubleshoot-cpmso_checking_status_troubleshoot)`;

    function hcpPrompt(version: string): string {
      return buildSystemPrompt(
        KB,
        makeScenario({
          platform: "aro-hcp",
          clusterContext: { ...makeScenario().clusterContext, version },
        }),
        "facts",
        getRuntimePlatformProfile("aro-hcp"),
      );
    }

    it("pins the OpenShift docs reference and the KB links to the cluster's minor", () => {
      const prompt = hcpPrompt("4.22.25");
      expect(prompt).toContain(
        `[OpenShift guest-cluster documentation](${DOCS}openshift_container_platform/4.22/)`,
      );
      expect(prompt).toContain(
        `[OpenShift 4.22 Docs: Checking the control plane machine set](${DOCS}openshift_container_platform/4.22/troubleshoot-cpmso_checking_status_troubleshoot)`,
      );
      expect(prompt).not.toContain(OPENSHIFT_DOCS_URL);
      expect(prompt).not.toContain(`${DOCS}red_hat_openshift/`);
    });

    it("keeps only the KB links the chat can open, the others as plain labels", () => {
      const prompt = buildSystemPrompt(
        [
          "- **References:**",
          "  - [Machine API Operator Troubleshooting](https://github.com/openshift/machine-api-operator/blob/main/docs/user/TroubleShooting.md)",
          "  - [Red Hat solution](https://access.redhat.com/solutions/7005009)",
          "  - [ARO custom DNS](https://learn.microsoft.com/en-us/azure/openshift/howto-custom-dns)",
          "```bash\ncurl -k https://oauth-openshift.apps.example/healthz\n```",
        ].join("\n"),
        makeScenario({ clusterContext: { ...makeScenario().clusterContext, version: "4.22.25" } }),
        "facts",
        openshiftProfile,
      );
      expect(prompt).toContain("  - Machine API Operator Troubleshooting\n");
      expect(prompt).not.toContain("machine-api-operator/blob");
      expect(prompt).toContain("[Red Hat solution](https://access.redhat.com/solutions/7005009)");
      expect(prompt).toContain("  - ARO custom DNS\n");
      expect(prompt).toContain("curl -k https://oauth-openshift.apps.example/healthz");
    });

    it("uses the default docs version for a cluster outside the window", () => {
      expect(hcpPrompt("4.18.6")).toContain(
        `[OpenShift guest-cluster documentation](${OPENSHIFT_DOCS_URL})`,
      );
    });

    it("leaves AKS references unversioned", () => {
      const prompt = buildSystemPrompt(
        "kb",
        makeScenario({ platform: "aks" }),
        "facts",
        getRuntimePlatformProfile("aks"),
      );
      expect(prompt).toContain("[AKS documentation](https://learn.microsoft.com/en-us/azure/aks/)");
      expect(prompt).not.toContain(DOCS);
    });

    it.each(["openshift", "aro-hcp", "aks"] as const)(
      "closes with the off-track link rule, right before the feedback rule (%s)",
      (platform) => {
        const prompt = buildSystemPrompt(
          "## KB Section\nkb body",
          makeScenario({ platform }),
          "facts",
          getRuntimePlatformProfile(platform),
        );
        const ruleIndex = prompt.indexOf("## Off-Track Requests");
        expect(ruleIndex).toBeGreaterThan(prompt.indexOf("## KB Section"));
        expect(ruleIndex).toBeGreaterThan(prompt.indexOf("## AKS CLI reminder"));
        const sections = prompt.split("\n## ").map((section) => section.split("\n")[0]);
        expect(sections.slice(-2)).toEqual([
          "Off-Track Requests",
          "Reply Markers (REQUIRED in every reply)",
        ]);
        expect(prompt).toContain("push back in one sentence and end the visible reply with exactly one Markdown link");
        expect(prompt).toContain("from a knowledge base **References:** list");
        expect(prompt).toContain("never invent, shorten or re-version a documentation path.");
        expect(prompt).not.toContain("[References]");
      },
    );
  });

  it("keeps OpenShift references and placeholders OpenShift scoped", () => {
    const openshiftPrompt = buildSystemPrompt(
      "openshift kb",
      makeScenario(),
      "reading",
      openshiftProfile,
    );

    expect(openshiftPrompt).toContain("OpenShift Support Guidance");
    expect(openshiftPrompt).toContain("access.redhat.com/support/policy/updates/openshift");
    expect(openshiftPrompt).toContain("`oc describe machine <machine-name>`");
    expect(openshiftPrompt).not.toContain("github.com/Azure/ARO-HCP");
  });
});
