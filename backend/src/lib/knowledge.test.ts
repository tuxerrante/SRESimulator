import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("fs/promises", () => ({
  readFile: vi.fn(),
}));

import { readFile } from "fs/promises";
import { join, resolve } from "path";
import type { Scenario } from "../../../shared/types/game";
import type { PlatformId } from "../../../shared/types/platform";
import type { KBSection } from "./knowledge";
import type { TerminalHistoryEntry } from "./reported-terminal";
import { knowledgeQueryTerms } from "./solution-guard";

const mockedReadFile = vi.mocked(readFile);

const MOCK_INVESTIGATION = `## The Five Phases
Overview of methodology

## 1. Reading
Read the ticket carefully`;

const MOCK_ALERTS = `## Cluster Availability & Health

### Cluster Shutdown & Failed Restart
- Symptoms: API pods offline
- Fix: Restart VMs

### Missing Master Node / Disturbed Indexing
- Symptoms: master-2 missing
- Fix: Redeploy machine

## Networking & Security

### DNS Issues
- Symptoms: DNS resolution failing
- Fix: Check CoreDNS`;

const MOCK_COMMUNITY = `## Networking

### Route Returns 503 After Applying NetworkPolicy
- Symptoms: route returns 503
- Root Cause: deny-by-default NetworkPolicy

## Node Health

### Node NotReady -- Kubelet or CRI-O Failure
- Symptoms: node NotReady
- Root Cause: kubelet crash`;

const MOCK_AKS_PLATFORM = `## AKS Investigation Notes

### AKS managed cluster boundaries
- Focus on AKS nodepool evidence and managed cluster symptoms.

### kubectl guidance
- Use kubectl against workloads and nodes first.`;

const MOCK_CLASSIC_PLATFORM = `## ARO Classic Investigation Notes

### Machine API guidance
- Use oc against machines and cluster operators.`;

const MOCK_HCP_PLATFORM = `## ARO HCP Investigation Notes

### Guest cluster boundary
- Use oc in the guest cluster and escalate management-plane evidence.`;

function setupMocks() {
  mockedReadFile.mockImplementation(async (filePath) => {
    const p = String(filePath).replace(/\\/g, "/");
    if (p.includes("sre-investigation-techniques")) return MOCK_INVESTIGATION;
    if (p.includes("Openshift-clusters-alerts-resolutions")) return MOCK_ALERTS;
    if (p.includes("Community-reported-issues")) return MOCK_COMMUNITY;
    if (p.includes("platforms/aks/platform-operations.md")) return MOCK_AKS_PLATFORM;
    if (p.includes("platforms/openshift/platform-operations.md")) {
      return MOCK_CLASSIC_PLATFORM;
    }
    if (p.includes("platforms/aro-hcp/platform-operations.md")) {
      return MOCK_HCP_PLATFORM;
    }
    throw new Error("Unknown file");
  });
}

describe("loadKnowledgeBase", () => {
  beforeEach(() => {
    vi.resetModules();
    mockedReadFile.mockReset();
  });

  it("loads only shared and AKS knowledge for AKS sessions", async () => {
    setupMocks();

    const { loadKnowledgeBase: freshLoad } = await import("./knowledge");
    const result = await freshLoad("aks");

    expect(result).toContain("sre investigation techniques");
    expect(result).toContain("The Five Phases");
    expect(result).toContain("AKS Investigation Notes");
    expect(result).not.toContain("Cluster Availability");
    expect(result).not.toContain("Route Returns 503");
    expect(result).not.toContain("ARO Classic Investigation Notes");
  });

  it("loads classic issue files only for ARO Classic sessions", async () => {
    setupMocks();

    const { loadKnowledgeBase: freshLoad } = await import("./knowledge");
    const result = await freshLoad("openshift");

    expect(result).toContain("Cluster Availability");
    expect(result).toContain("Route Returns 503");
    expect(result).toContain("ARO Classic Investigation Notes");
    expect(result).not.toContain("AKS Investigation Notes");
  });

  it("does not load classic issue files for ARO HCP sessions", async () => {
    setupMocks();

    const { loadKnowledgeBase: freshLoad } = await import("./knowledge");
    const result = await freshLoad("aro-hcp");

    expect(result).toContain("ARO HCP Investigation Notes");
    expect(result).not.toContain("Cluster Availability");
    expect(result).not.toContain("Route Returns 503");
  });

  it("handles missing files gracefully", async () => {
    mockedReadFile.mockRejectedValue(new Error("ENOENT"));

    const { loadKnowledgeBase: freshLoad } = await import("./knowledge");
    const result = await freshLoad();

    expect(result).toBe("");
  });
});

describe("loadKnowledgeSections", () => {
  beforeEach(() => {
    vi.resetModules();
    mockedReadFile.mockReset();
  });

  it("parses KB files into sections with titles and keywords", async () => {
    setupMocks();

    const { loadKnowledgeSections } = await import("./knowledge");
    const sections = await loadKnowledgeSections("aks");

    expect(sections.length).toBeGreaterThan(0);

    const titles = sections.map((s) => s.title);
    expect(titles).toContain("The Five Phases");
    expect(titles).toContain("AKS managed cluster boundaries");
    expect(titles).not.toContain("Cluster Shutdown & Failed Restart");
    expect(titles).not.toContain("Route Returns 503 After Applying NetworkPolicy");
  });

  it("caches sections after first load", async () => {
    setupMocks();

    const { loadKnowledgeSections } = await import("./knowledge");
    const first = await loadKnowledgeSections("aks");
    const second = await loadKnowledgeSections("aks");

    expect(first).toBe(second);
  });
});

describe("queryKnowledgeSections", () => {
  beforeEach(() => {
    vi.resetModules();
    mockedReadFile.mockReset();
  });

  it("always includes investigation methodology sections", async () => {
    setupMocks();

    const { loadKnowledgeSections, queryKnowledgeSections } = await import("./knowledge");
    const sections = await loadKnowledgeSections("aks");
    const result = queryKnowledgeSections(sections, ["unrelated query"], 8000);

    expect(result).toContain("The Five Phases");
    expect(result).toContain("Reading");
  });

  it("selects sections matching scenario keywords", async () => {
    setupMocks();

    const { loadKnowledgeSections, queryKnowledgeSections } = await import("./knowledge");
    const sections = await loadKnowledgeSections("aks");
    const result = queryKnowledgeSections(
      sections,
      ["nodepool managed cluster"],
      8000,
    );

    expect(result).toContain("AKS managed cluster boundaries");
    expect(result).not.toContain("Route Returns 503");
  });

  it("combines shared and platform-specific knowledge files for aks sessions", async () => {
    setupMocks();

    const { loadKnowledgeSections, queryKnowledgeSections } = await import("./knowledge");
    const sections = await loadKnowledgeSections("aks");
    const result = queryKnowledgeSections(sections, ["nodepool", "managed cluster"], 8000);

    expect(result).toContain("The Five Phases");
    expect(result).toContain("AKS");
  });

  it("respects maxChars limit", async () => {
    setupMocks();

    const { loadKnowledgeSections, queryKnowledgeSections } = await import("./knowledge");
    const sections = await loadKnowledgeSections("aks");
    const result = queryKnowledgeSections(sections, ["everything"], 500);

    expect(result.length).toBeLessThanOrEqual(500);
  });

  it("truncates investigation text when it alone exceeds maxChars", async () => {
    setupMocks();

    const { loadKnowledgeSections, queryKnowledgeSections } = await import("./knowledge");
    const sections = await loadKnowledgeSections("aks");
    const result = queryKnowledgeSections(sections, ["NetworkPolicy 503"], 30);

    expect(result.length).toBeLessThanOrEqual(30);
  });
});

describe("queryKnowledgeSections player message weight", () => {
  function section(title: string, keywords: string[] = []): KBSection {
    return { title, content: `## ${title}\n\nbody`, source: "kb.md", keywords };
  }

  async function order(sections: KBSection[], scenario: string, message: string): Promise<string[]> {
    const { queryKnowledgeSections } = await import("./knowledge");
    const result = queryKnowledgeSections(sections, [scenario], 8000, message);
    return sections
      .filter((entry) => result.includes(entry.content))
      .sort((left, right) => result.indexOf(left.content) - result.indexOf(right.content))
      .map((entry) => entry.title);
  }

  // "Top" is the scenario's best section and always comes first; the
  // assertions are about the order of the two below it.
  const top = section("Top Section", ["etcd"]);

  it("caps what many distinct player words add to one section", async () => {
    // Scenario: Alpha 9 (three title hits), Beta 3. Seven distinct words of
    // Beta's title would add 7 uncapped and lift it over Alpha.
    const alpha = section("Alpha Section");
    const beta = section("Beta Gamma Delta Epsilon Theta Kappa Lambda Sigma");
    const scenario = "top top top top etcd alpha alpha alpha beta";
    expect(await order([top, beta, alpha], scenario, "")).toEqual([
      "Top Section",
      "Alpha Section",
      "Beta Gamma Delta Epsilon Theta Kappa Lambda Sigma",
    ]);
    expect(
      await order([top, beta, alpha], scenario, "gamma delta epsilon theta kappa lambda sigma"),
    ).toEqual(["Top Section", "Alpha Section", "Beta Gamma Delta Epsilon Theta Kappa Lambda Sigma"]);
  });

  it("counts a repeated player word once", async () => {
    // Scenario: Alpha 5 (title hit and shared tech term), Beta 3. "beta"
    // counted once adds 1; counted per occurrence it would add the full cap.
    const alpha = section("Alpha Section", ["dns"]);
    const beta = section("Beta Omega Psi");
    const scenario = "top top top top etcd alpha beta dns";
    expect(await order([top, beta, alpha], scenario, "beta ".repeat(10))).toEqual([
      "Top Section",
      "Alpha Section",
      "Beta Omega Psi",
    ]);
    // Three distinct words pass the gap and flip the order, so the message
    // still counts.
    expect(await order([top, beta, alpha], scenario, "beta beta omega psi")).toEqual([
      "Top Section",
      "Beta Omega Psi",
      "Alpha Section",
    ]);
  });
});

describe("queryKnowledgeSections on the repository knowledge base", () => {
  const repo = resolve(__dirname, "../../..");
  const RAN: TerminalHistoryEntry[] = [{ command: "oc get nodes", output: "", exitCode: 0 }];

  // Sections each OpenShift scenario selects once a command ran, in order. The AKS and ARO HCP guides fit, so they are always whole. A change here changes what the Dungeon Master knows
  // about the incident: check that every listed section still fits it.
  const SELECTED: Record<string, string[]> = {
    "openshift-easy-master-node-deleted": [
      "Master-0 Machine in Failed State",
      "HighOverallControlPlaneMemory (Recurring)",
      "Master Node Deleted",
    ],
    "synthetic-config-pool-degraded": [
      'MCO Degraded -- Configuration Drift ("Unexpected on-disk state")',
      "Upgrade Stuck (Partition Table)",
    ],
    "synthetic-api-unavailable": [
      "etcd Insufficient Members",
      "HighOverallControlPlaneMemory (Recurring)",
      "Kube-apiserver Hard Down",
      "High-signal areas",
    ],
  };

  // The repository has only easy scenarios, so these stand in for harder ones.
  const SYNTHETIC = [
    {
      id: "synthetic-config-pool-degraded",
      title: "Worker config pool is degraded",
      description: "The machine config operator reports unexpected on-disk state on a worker node.",
      incidentTicket: { title: "Worker stuck after a config change", description: "One worker stays cordoned." },
      clusterContext: {
        alerts: [{ name: "MCDDrainError" }],
        recentEvents: ["machineconfigpool/worker Degraded: unexpected on-disk state on one node"],
      },
    },
    {
      id: "synthetic-api-unavailable",
      title: "API requests time out",
      description: "Control plane nodes restarted and etcd reports insufficient members.",
      incidentTicket: { title: "API requests time out", description: "Nobody can deploy." },
      clusterContext: {
        alerts: [{ name: "etcdInsufficientMembers" }, { name: "KubeAPIDown" }],
        recentEvents: ["Two control plane nodes restarted", "etcd cluster has insufficient members"],
      },
    },
  ] as unknown as Scenario[];

  // The same before the first command, from what the player can see.
  const SELECTED_BEFORE_COMMAND: Record<string, string[]> = {
    "openshift-easy-master-node-deleted": [
      "Master-0 Machine in Failed State",
      "HighOverallControlPlaneMemory (Recurring)",
      "Master Node Deleted",
    ],
    "synthetic-config-pool-degraded": [
      'MCO Degraded -- Configuration Drift ("Unexpected on-disk state")',
      "Missing Master Node / Disturbed Indexing",
      "Master Node Deleted",
      "Resolv.conf Parsing Error",
    ],
    "synthetic-api-unavailable": [
      "etcd Insufficient Members",
      "HighOverallControlPlaneMemory (Recurring)",
      "Kube-apiserver Hard Down",
      "LB Throttling / Storage Account API Flood",
      "Master Node Deleted",
    ],
  };

  // A benign message, then other sections' titles, alert names and tech terms
  // pasted over and over.
  const PLAYER_MESSAGES = [
    "the master machine shows Failed, can I just delete it?",
    "authentication oauth route unreachable ".repeat(40),
    "etcdMembersDown MachineWithNoRunningPhase KubeAPIErrorBudgetBurn ClusterOperatorDegraded ".repeat(30),
    "webhook certificate ingress route registry storage networking dns ".repeat(30),
  ];

  async function loadOpenShiftCatalog(): Promise<Scenario[]> {
    const fs = await vi.importActual<typeof import("fs/promises")>("fs/promises");
    const dir = join(repo, "scenarios/openshift/easy");
    const names = (await fs.readdir(dir)).filter((file) => file.endsWith(".json"));
    return Promise.all(names.map(async (name) => JSON.parse(await fs.readFile(join(dir, name), "utf8")) as Scenario));
  }

  async function selectedFor(platform: PlatformId, scenario: Scenario, message = "", history = RAN, dashboardOpened = true) {
    const { loadKnowledgeSections, queryKnowledgeSections } = await import("./knowledge");
    const sections = await loadKnowledgeSections(platform);
    const result = queryKnowledgeSections(
      sections,
      knowledgeQueryTerms(scenario, history, dashboardOpened),
      8000,
      message,
    );
    return sections
      .filter((section) => section.source !== "sre-investigation-techniques.md")
      .filter((section) => result.includes(section.content))
      .sort((left, right) => result.indexOf(left.content) - result.indexOf(right.content))
      .map((section) => section.title);
  }

  beforeEach(async () => {
    vi.resetModules();
    const fs = await vi.importActual<typeof import("fs/promises")>("fs/promises");
    mockedReadFile.mockImplementation(fs.readFile as typeof readFile);
    vi.stubEnv("KNOWLEDGE_BASE_DIR", resolve(repo, "knowledge_base"));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("selects the recorded sections, and keeps the best one whatever the player says", async () => {
    const scenarios = [...(await loadOpenShiftCatalog()), ...SYNTHETIC];
    expect(scenarios.map(({ id }) => id).sort()).toEqual(Object.keys(SELECTED).sort());
    for (const scenario of scenarios) {
      const { id } = scenario;
      expect({ id, titles: await selectedFor("openshift", scenario) }).toEqual({ id, titles: SELECTED[id] });
      for (const message of PLAYER_MESSAGES) {
        expect((await selectedFor("openshift", scenario, message))[0]).toBe(SELECTED[id][0]);
      }
    }
  });

  it("selects the recorded sections before the first command, whatever the hidden description says", async () => {
    for (const scenario of [...(await loadOpenShiftCatalog()), ...SYNTHETIC]) {
      const { id } = scenario;
      const titles = SELECTED_BEFORE_COMMAND[id];
      expect({ id, titles: await selectedFor("openshift", scenario, "", []) }).toEqual({ id, titles });
      const reworded = { ...scenario, description: "webhook certificate ingress route registry storage" };
      expect(await selectedFor("openshift", reworded, "", [])).toEqual(titles);
    }
  });

  it("does not select by the alerts and events of a Dashboard that the player has not opened", async () => {
    const [scenario] = await loadOpenShiftCatalog();
    const { clusterContext } = scenario;
    const quiet = { ...scenario, clusterContext: { ...clusterContext, alerts: [], recentEvents: [] } };
    expect(await selectedFor("openshift", scenario, "", [], false)).toEqual(await selectedFor("openshift", quiet, "", []));
    expect(await selectedFor("openshift", scenario, "", [], false)).not.toEqual(await selectedFor("openshift", scenario, "", []));
  });

  it.each(["aro-hcp", "aks"] as const)("includes the whole %s guide", async (platform) => {
    const { loadKnowledgeSections, queryKnowledgeSections } = await import("./knowledge");
    const sections = await loadKnowledgeSections(platform);
    const result = queryKnowledgeSections(sections, ["unrelated"], 8000);
    expect(sections.filter((section) => !result.includes(section.content))).toEqual([]);
  });
});
