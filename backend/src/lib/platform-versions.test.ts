import { readdir, readFile } from "fs/promises";
import { join, relative, resolve, sep } from "path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  OPENSHIFT_DOCS_URL,
  PLATFORM_VERSION_CHECK,
  PLATFORM_VERSION_WINDOWS,
  formatVersionRange,
  isRangeWithin,
  isVersionInRange,
  kubernetesMinorOf,
  pinOpenShiftDocsLinks,
  type VersionRange,
} from "../../../shared/platform-versions";
import type { Scenario } from "../../../shared/types/game";
import { PLATFORM_IDS, type PlatformId } from "../../../shared/types/platform";
import { getVersionRangeViolation } from "./scenario-validation";

const REPO_ROOT = resolve(__dirname, "../../..");
const SCENARIO_ROOT = join(REPO_ROOT, "scenarios");

async function readCatalogScenarios(): Promise<
  { file: string; platform: PlatformId; scenario: Scenario }[]
> {
  const names = await readdir(SCENARIO_ROOT, { recursive: true });
  return Promise.all(
    names
      .filter((name) => name.endsWith(".json"))
      .map(async (name) => {
        const file = join(SCENARIO_ROOT, name);
        return {
          file,
          platform: name.split(sep)[0] as PlatformId,
          scenario: JSON.parse(await readFile(file, "utf8")) as Scenario,
        };
      }),
  );
}

describe("platform version windows", () => {
  it.each(PLATFORM_IDS)("%s window is ordered, sourced and holds its sample", (platform) => {
    const window = PLATFORM_VERSION_WINDOWS[platform];
    expect(isRangeWithin(window, window)).toBe(true);
    expect(isVersionInRange(window.sampleUpgrade.from, window)).toBe(true);
    expect(isVersionInRange(window.sampleUpgrade.to, window)).toBe(true);
    expect(window.sources.length).toBeGreaterThan(0);
    for (const source of window.sources) {
      expect(source).toMatch(/^https:\/\//);
    }
  });

  it.each(PLATFORM_IDS)("%s window lists its minors in order and spans them", (platform) => {
    const window = PLATFORM_VERSION_WINDOWS[platform];
    expect(window.min).toBe(window.minors[0]);
    expect(window.max).toBe(window.minors[window.minors.length - 1]);
    for (const [index, minor] of window.minors.entries()) {
      expect(isVersionInRange(`${minor}.0`, window)).toBe(true);
      if (index > 0) {
        expect(isVersionInRange(minor, { min: window.minors[index - 1], max: window.minors[index - 1] })).toBe(false);
      }
    }
  });

  it("rejects ARO HCP minors between 4.22 and 5.0 that no lifecycle page lists", () => {
    const hcp = PLATFORM_VERSION_WINDOWS["aro-hcp"];
    expect(isVersionInRange("4.22.25", hcp)).toBe(true);
    expect(isVersionInRange("5.0.4", hcp)).toBe(true);
    expect(isVersionInRange("4.23.0", hcp)).toBe(false);
    expect(isVersionInRange("4.99.0", hcp)).toBe(false);
    expect(isRangeWithin({ min: "4.23", max: "5.0" }, hcp)).toBe(false);
    expect(
      getVersionRangeViolation({ version: "4.23.0", upgradeHistory: [] }, hcp),
    ).toBe(`clusterContext.version 4.23.0 is outside ${formatVersionRange(hcp)}`);
  });

  it.each(PLATFORM_IDS)("%s window maps every minor to a Kubernetes minor", (platform) => {
    for (const minor of PLATFORM_VERSION_WINDOWS[platform].minors) {
      expect(kubernetesMinorOf(platform, `${minor}.1`), minor).toMatch(/^1\.\d+$/);
    }
  });

  it("maps OpenShift minors to the Kubernetes minor they ship", () => {
    expect(kubernetesMinorOf("openshift", "4.20.49")).toBe("1.33");
    expect(kubernetesMinorOf("aro-hcp", "5.0.4")).toBe("1.36");
    expect(kubernetesMinorOf("aks", "1.37.1")).toBe("1.37");
    expect(kubernetesMinorOf("openshift", "4.99.0")).toBeNull();
    expect(kubernetesMinorOf("openshift", "latest")).toBeNull();
  });

  it("schedules the next review after the verification date", () => {
    expect(Date.parse(PLATFORM_VERSION_CHECK.reviewBy)).toBeGreaterThan(
      Date.parse(PLATFORM_VERSION_CHECK.verifiedOn),
    );
  });

  it("compares by minor across majors and ignores prefixes and build suffixes", () => {
    const range: VersionRange = { min: "4.21", max: "5.0" };
    expect(isVersionInRange("4.21.0", range)).toBe(true);
    expect(isVersionInRange("4.22", range)).toBe(true);
    expect(isVersionInRange("5.0.4", range)).toBe(true);
    expect(isVersionInRange("v4.21.3+rhcos", range)).toBe(true);
    expect(isVersionInRange("4.20.99", range)).toBe(false);
    expect(isVersionInRange("5.1.0", range)).toBe(false);
    expect(isVersionInRange("latest", range)).toBe(false);
    expect(isRangeWithin({ min: "4.22", max: "4.21" }, range)).toBe(false);
  });

  it("names the first scenario version outside a range", () => {
    expect(
      getVersionRangeViolation(
        {
          version: "4.21.1",
          upgradeHistory: [
            { from: "4.19.9", to: "4.21.1", status: "completed", timestamp: "t" },
          ],
        },
        { min: "4.20", max: "4.21" },
      ),
    ).toBe("clusterContext.upgradeHistory[0].from 4.19.9 is outside 4.20 to 4.21");
  });
});

describe("pinOpenShiftDocsLinks", () => {
  const kb = `[OpenShift 5.0 Docs: DNS](${OPENSHIFT_DOCS_URL}dns) [AKS](https://learn.microsoft.com/en-us/azure/aks/)`;

  it("moves docs links and their labels to the cluster's minor", () => {
    expect(pinOpenShiftDocsLinks(kb, "aro-hcp", "4.22.25")).toBe(
      `[OpenShift 4.22 Docs: DNS](${OPENSHIFT_DOCS_URL.replace("5.0", "4.22")}dns) [AKS](https://learn.microsoft.com/en-us/azure/aks/)`,
    );
  });

  it("leaves the text as written outside the platform's own window", () => {
    // 4.20 is in the ARO HCP window, not the OpenShift one.
    for (const version of ["4.20.49", "4.2", "latest", undefined]) {
      expect(pinOpenShiftDocsLinks(kb, "openshift", version)).toBe(kb);
    }
  });
});

describe("scenario catalog version ranges", () => {
  afterEach(() => {
    delete process.env.SCENARIO_CATALOG_DIR;
  });

  it("declares a range inside its platform window for every catalog scenario", async () => {
    const scenarios = await readCatalogScenarios();
    expect(scenarios.length).toBeGreaterThan(0);
    for (const { file, platform, scenario } of scenarios) {
      const range = scenario.validVersions;
      expect(range, file).toBeDefined();
      expect(isRangeWithin(range!, PLATFORM_VERSION_WINDOWS[platform]), file).toBe(true);
      expect(getVersionRangeViolation(scenario.clusterContext, range!), file).toBeNull();
    }
  });

  it("names no version outside its range anywhere in a catalog scenario's text", async () => {
    // Free text (events, alert messages) is not covered by the loader's
    // structured check, so scan the whole file for the platform's versions.
    const versionPattern: Record<PlatformId, RegExp> = {
      aks: /\bv?1\.\d+(?:\.\d+)?\b/g,
      openshift: /\b[45]\.\d+\.\d+\b/g,
      "aro-hcp": /\b[45]\.\d+\.\d+\b/g,
    };
    for (const { file, platform, scenario } of await readCatalogScenarios()) {
      const text = JSON.stringify({ ...scenario, validVersions: undefined });
      for (const [version] of text.matchAll(versionPattern[platform])) {
        expect(isVersionInRange(version, scenario.validVersions!), `${file}: ${version}`).toBe(true);
      }
    }
  });

  it("records exactly the catalog scenarios in docs/platform-versions.md", async () => {
    const record = await readFile(join(REPO_ROOT, "docs", "platform-versions.md"), "utf8");
    const rows = [...record.matchAll(/^\| `([a-z0-9-]+)` \|/gm)].map(([, id]) => id);
    const ids = (await readCatalogScenarios()).map(({ scenario }) => scenario.id);
    expect(rows.sort()).toEqual(ids.sort());
  });

  it("ships easy scenarios for every platform and nothing harder", async () => {
    const scenarios = await readCatalogScenarios();
    for (const { file, scenario } of scenarios) {
      expect(relative(SCENARIO_ROOT, file).split(sep)[1], file).toBe("easy");
      expect(scenario.difficulty, file).toBe("easy");
    }
    expect(new Set(scenarios.map(({ platform }) => platform))).toEqual(new Set(PLATFORM_IDS));
  });

  it("loads the repository catalog through the validating loader", async () => {
    process.env.SCENARIO_CATALOG_DIR = SCENARIO_ROOT;
    vi.resetModules();
    const catalogModule = await import("./scenario-catalog");
    for (const platform of PLATFORM_IDS) {
      await expect(
        catalogModule.getCatalogScenario({ platform, difficulty: "easy" }),
      ).resolves.toMatchObject({ platform, difficulty: "easy" });
    }
    await expect(catalogModule.assertCatalogCoverage()).rejects.toThrow(
      /ships only easy scenarios.*SCENARIO_CATALOG_DIR/,
    );
  });
});
