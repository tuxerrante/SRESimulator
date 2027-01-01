import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readdirSync, readFileSync } from "fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { PLATFORM_VERSION_WINDOWS, formatVersionRange } from "../../../shared/platform-versions";
import type { Difficulty, Scenario } from "../../../shared/types/game";
import { PLATFORM_IDS, type PlatformId } from "../../../shared/types/platform";

function validScenario(platform: PlatformId = "aks", difficulty: Difficulty = "easy") {
  const window = PLATFORM_VERSION_WINDOWS[platform];
  return {
    id: "scenario_retryable",
    platform,
    title: "Retryable catalog scenario",
    difficulty,
    validVersions: { min: window.min, max: window.max },
    description: "A valid scenario after a failed catalog load.",
    incidentTicket: {
      id: "IcM-100",
      severity: "Sev3",
      title: "Catalog retry",
      description: "Catalog recovered after invalid JSON.",
      customerImpact: "Low",
      reportedTime: "{{daysAgo:1}}",
      clusterName: "cluster-retry",
      region: "eastus",
    },
    clusterContext: {
      name: "cluster-retry",
      version: window.sampleUpgrade.to,
      region: "eastus",
      nodeCount: 3,
      status: "Degraded",
      recentEvents: ["{{minutesAgo:10}} - event"],
      alerts: [
        {
          name: "AlertOne",
          severity: "warning",
          message: "warning message",
          firingTime: "{{minutesAgo:5}}",
        },
      ],
      upgradeHistory: [
        {
          from: window.sampleUpgrade.from,
          to: window.sampleUpgrade.to,
          status: "completed",
          timestamp: "{{daysAgo:2}}",
        },
      ],
    },
  };
}

function validScenarioJson(platform: PlatformId = "aks") {
  return JSON.stringify(validScenario(platform));
}

const SCENARIO_ROOT = join(__dirname, "../../../scenarios");
const STEM_LENGTH = 4;

/** Title words whose stem occurs in a word of the file name, or the reverse. */
function sharedStems(title: string, fileName: string): string[] {
  const words = (text: string) =>
    text.toLowerCase().split(/[^a-z0-9]+/).filter((word) => word.length >= STEM_LENGTH);
  const fileWords = words(fileName.replace(/\.json$/, ""));
  return words(title).filter((word) =>
    fileWords.some(
      (fileWord) =>
        fileWord.includes(word.slice(0, STEM_LENGTH)) ||
        word.includes(fileWord.slice(0, STEM_LENGTH)),
    ),
  );
}

// The file name states the cause; the header shows the title for the whole game.
describe("easy scenario titles", () => {
  it.each(PLATFORM_IDS)("do not repeat the %s file name", async (platform) => {
    const dir = join(SCENARIO_ROOT, platform, "easy");
    const files = (await readdir(dir)).filter((name) => name.endsWith(".json"));
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const { title } = JSON.parse(await readFile(join(dir, file), "utf8")) as { title: string };
      expect(sharedStems(title, file), `${platform}/easy/${file}: "${title}"`).toEqual([]);
    }
  });

  it.each([
    ["Master Node Deleted", "master-node-deleted.json", ["master", "node", "deleted"]],
    ["ImagePullBackOff in AKS", "image-pull-backoff.json", ["imagepullbackoff"]],
    ["Network Policies Block Traffic", "networkpolicy.json", ["network", "policies"]],
  ])("flags %s for %s", (title, file, expected) => {
    expect(sharedStems(title, file)).toEqual(expected);
  });
});

describe("catalog ticket times", () => {
  const minutesAgo = (stamp: string) => Number(/^\{\{minutesAgo:(\d+)\}\}$/.exec(stamp)?.[1]);
  const files = readdirSync(SCENARIO_ROOT, { recursive: true, encoding: "utf8" }).filter((file) =>
    file.endsWith(".json"),
  );

  it.each(files)("reports %s within 30 minutes of an alert", (file) => {
    const { incidentTicket, clusterContext } = JSON.parse(
      readFileSync(join(SCENARIO_ROOT, file), "utf8"),
    ) as Scenario;
    const reported = minutesAgo(incidentTicket.reportedTime);
    const delays = clusterContext.alerts.map((alert) => minutesAgo(alert.firingTime) - reported);
    const lastBefore = Math.min(...delays.filter((delay) => delay > 0));
    expect(lastBefore).toBeLessThanOrEqual(30);
  });
});

describe("scenario catalog", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "scenario-catalog-"));
    process.env.SCENARIO_CATALOG_DIR = tmpDir;
    vi.resetModules();
  });

  afterEach(async () => {
    delete process.env.SCENARIO_CATALOG_DIR;
    await rm(tmpDir, { recursive: true, force: true });
  });

  it("offers an easy game only to a player who asked for another difficulty", async () => {
    await mkdir(join(tmpDir, "aks"), { recursive: true });
    const catalogModule = await import("./scenario-catalog");

    await expect(
      catalogModule.getCatalogScenario({ platform: "aks", difficulty: "hard" }),
    ).rejects.toMatchObject({
      status: 503,
      clientMessage: "No hard incident could be generated right now. Try again later, or play an easy one.",
    });
    await expect(
      catalogModule.getCatalogScenario({ platform: "aks", difficulty: "easy" }),
    ).rejects.toMatchObject({
      status: 503,
      clientMessage: "No easy incident could be generated right now. Try again later.",
    });
  });

  it("retries loading after an initial catalog failure is fixed", async () => {
    await mkdir(join(tmpDir, "aks", "easy"), { recursive: true });
    const scenarioPath = join(tmpDir, "aks", "easy", "retryable.json");
    await writeFile(scenarioPath, "{");

    const catalogModule = await import("./scenario-catalog");

    await expect(
      catalogModule.getCatalogScenario({ platform: "aks", difficulty: "easy" }),
    ).rejects.toMatchObject({
      clientMessage: "Scenario catalog is invalid.",
    });

    await writeFile(scenarioPath, validScenarioJson("aks"));

    await expect(
      catalogModule.getCatalogScenario({ platform: "aks", difficulty: "easy" }),
    ).resolves.toMatchObject({
      id: "scenario_retryable",
      platform: "aks",
      difficulty: "easy",
    });
  });

  it("repeats a recent scenario only when nothing else is left, the oldest first", async () => {
    await mkdir(join(tmpDir, "aks", "easy"), { recursive: true });
    for (const title of ["One", "Two", "Three"]) {
      await writeFile(
        join(tmpDir, "aks", "easy", `${title}.json`),
        JSON.stringify({ ...validScenario("aks"), id: `scenario_${title}`, title }),
      );
    }
    const { getCatalogScenario } = await import("./scenario-catalog");
    const pick = async (...recentTitles: string[]) =>
      (await getCatalogScenario({ platform: "aks", difficulty: "easy", recentTitles })).title;

    for (const random of [0, 0.999]) {
      vi.spyOn(Math, "random").mockReturnValue(random);
      expect(await pick("Two", "Three")).toBe("One");
      expect(await pick("Two", "One", "Three")).toBe("Three");
    }
    vi.mocked(Math.random).mockRestore();
  });

  it("fails startup validation when any supported platform/difficulty pair has zero scenarios", async () => {
    await mkdir(join(tmpDir, "openshift", "easy"), { recursive: true });
    await writeFile(
      join(tmpDir, "openshift", "easy", "retryable.json"),
      validScenarioJson("openshift"),
    );

    const catalogModule = await import("./scenario-catalog");

    await expect(catalogModule.assertCatalogCoverage()).rejects.toMatchObject({
      clientMessage: "Scenario catalog is invalid.",
    });
  });

  it("passes startup validation when an external catalog covers every slot", async () => {
    for (const platform of PLATFORM_IDS) {
      for (const difficulty of ["easy", "medium", "hard"] as const) {
        await mkdir(join(tmpDir, platform, difficulty), { recursive: true });
        await writeFile(
          join(tmpDir, platform, difficulty, "synthetic.json"),
          JSON.stringify(validScenario(platform, difficulty)),
        );
      }
    }

    const catalogModule = await import("./scenario-catalog");

    await expect(catalogModule.assertCatalogCoverage()).resolves.toBeUndefined();
  });

  it("rejects catalog platformContext keys that are not part of the runtime schema", async () => {
    await mkdir(join(tmpDir, "aks", "easy"), { recursive: true });
    await writeFile(
      join(tmpDir, "aks", "easy", "invalid-platform-context.json"),
      JSON.stringify({
        ...JSON.parse(validScenarioJson("aks")),
        platformContext: {
          nodePools: ["pool-a"],
        },
      }),
    );

    const catalogModule = await import("./scenario-catalog");

    await expect(
      catalogModule.getCatalogScenario({ platform: "aks", difficulty: "easy" }),
    ).rejects.toMatchObject({
      clientMessage: "Scenario catalog is invalid.",
    });
  });

  it("loads a scenario whose versions sit inside its declared range", async () => {
    await mkdir(join(tmpDir, "aro-hcp", "easy"), { recursive: true });
    await writeFile(
      join(tmpDir, "aro-hcp", "easy", "in-range.json"),
      validScenarioJson("aro-hcp"),
    );

    const catalogModule = await import("./scenario-catalog");

    await expect(
      catalogModule.getCatalogScenario({ platform: "aro-hcp", difficulty: "easy" }),
    ).resolves.toMatchObject({
      clusterContext: {
        version: PLATFORM_VERSION_WINDOWS["aro-hcp"].sampleUpgrade.to,
      },
    });
  });

  const invalidVersionCases: {
    name: string;
    mutate: (scenario: ReturnType<typeof validScenario>) => unknown;
    message: RegExp;
  }[] = [
    {
      name: "a scenario without validVersions",
      mutate: (scenario) => {
        const withoutRange: Partial<typeof scenario> = { ...scenario };
        delete withoutRange.validVersions;
        return withoutRange;
      },
      message: /must declare validVersions/,
    },
    {
      name: "validVersions with a minors list it would not enforce",
      mutate: (scenario) => ({
        ...scenario,
        validVersions: { ...scenario.validVersions, minors: [scenario.validVersions.min] },
      }),
      message: /validVersions accepts only min and max, not minors/,
    },
    {
      name: "validVersions below the platform window",
      mutate: (scenario) => ({
        ...scenario,
        validVersions: { min: "1.20", max: scenario.validVersions.max },
      }),
      message: /must lie inside the supported aks window/,
    },
    {
      name: "validVersions with min above max",
      mutate: (scenario) => ({
        ...scenario,
        validVersions: {
          min: scenario.validVersions.max,
          max: scenario.validVersions.min,
        },
      }),
      message: /must lie inside the supported aks window/,
    },
    {
      name: "a cluster version outside validVersions",
      mutate: (scenario) => ({
        ...scenario,
        clusterContext: { ...scenario.clusterContext, version: "1.99.0" },
      }),
      message: /clusterContext\.version 1\.99\.0 is outside/,
    },
    {
      name: "an upgrade history version outside validVersions",
      mutate: (scenario) => ({
        ...scenario,
        clusterContext: {
          ...scenario.clusterContext,
          upgradeHistory: [
            { ...scenario.clusterContext.upgradeHistory[0], from: "1.20.1" },
          ],
        },
      }),
      message: /upgradeHistory\[0\]\.from 1\.20\.1 is outside/,
    },
  ];

  it("rejects a version between the window bounds that the window does not list", async () => {
    await mkdir(join(tmpDir, "aro-hcp", "easy"), { recursive: true });
    const scenario = validScenario("aro-hcp");
    await writeFile(
      join(tmpDir, "aro-hcp", "easy", "unlisted-minor.json"),
      JSON.stringify({
        ...scenario,
        clusterContext: {
          ...scenario.clusterContext,
          version: "4.23.0",
          upgradeHistory: [],
        },
      }),
    );

    const catalogModule = await import("./scenario-catalog");

    await expect(
      catalogModule.getCatalogScenario({ platform: "aro-hcp", difficulty: "easy" }),
    ).rejects.toThrow(
      `clusterContext.version 4.23.0 is outside ${formatVersionRange(PLATFORM_VERSION_WINDOWS["aro-hcp"])}`,
    );
  });

  it.each(invalidVersionCases)("rejects $name", async ({ mutate, message }) => {
    await mkdir(join(tmpDir, "aks", "easy"), { recursive: true });
    await writeFile(
      join(tmpDir, "aks", "easy", "invalid-version.json"),
      JSON.stringify(mutate(validScenario("aks"))),
    );

    const catalogModule = await import("./scenario-catalog");

    await expect(
      catalogModule.getCatalogScenario({ platform: "aks", difficulty: "easy" }),
    ).rejects.toThrow(message);
  });
});
