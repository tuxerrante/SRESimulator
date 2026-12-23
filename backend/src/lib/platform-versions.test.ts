import { readdir, readFile } from "fs/promises";
import { join, resolve } from "path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  OPENSHIFT_DOCS_URL,
  PLATFORM_VERSION_CHECK,
  PLATFORM_VERSION_WINDOWS,
  isRangeWithin,
  isVersionInRange,
  kubernetesMinorOf,
  openshiftDocsUrl,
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
  const entries: { file: string; platform: PlatformId; scenario: Scenario }[] = [];
  for (const platform of PLATFORM_IDS) {
    for (const difficulty of ["easy", "medium", "hard"]) {
      const dir = join(SCENARIO_ROOT, platform, difficulty);
      for (const name of (await readdir(dir)).filter((n) => n.endsWith(".json"))) {
        const file = join(dir, name);
        entries.push({
          file,
          platform,
          scenario: JSON.parse(await readFile(file, "utf8")) as Scenario,
        });
      }
    }
  }
  return entries;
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
    ).toBe("clusterContext.version 4.23.0 is outside 4.20, 4.21, 4.22 or 5.0");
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

// Built in pieces: scripts/game-platform-versions.test.sh flags a whole
// versioned docs link outside shared/platform-versions.ts.
const DOCS_ROOT = "https://docs.redhat.com/en/documentation/openshift_container_platform/";
const REDIRECTING_DOCS_ROOT = "https://docs.redhat.com/en/documentation/red_hat_openshift/";

describe("OpenShift docs links", () => {
  it("pins the docs to the cluster's minor when it is in a window", () => {
    expect(openshiftDocsUrl("openshift", "4.21.45")).toBe(`${DOCS_ROOT}4.21/`);
    expect(openshiftDocsUrl("aro-hcp", "4.22.25", "discover-cluster_dns_operator")).toBe(
      `${DOCS_ROOT}4.22/discover-cluster_dns_operator`,
    );
    expect(openshiftDocsUrl("openshift", "5.0.4")).toBe(`${DOCS_ROOT}5.0/`);
    expect(openshiftDocsUrl("aro-hcp", "4.20.49")).toBe(`${DOCS_ROOT}4.20/`);
  });

  it("pins only to a minor of the session platform's own window", () => {
    // 4.20 is in the ARO HCP window, not the OpenShift one.
    expect(openshiftDocsUrl("openshift", "4.20.49")).toBe(OPENSHIFT_DOCS_URL);
    expect(openshiftDocsUrl("aks", "4.22.25")).toBe(OPENSHIFT_DOCS_URL);
  });

  it("falls back to the default docs version outside every window", () => {
    expect(OPENSHIFT_DOCS_URL.startsWith(DOCS_ROOT)).toBe(true);
    for (const version of ["4.18.6", "4.99.0", "5.1.0", "latest", "", undefined]) {
      expect(openshiftDocsUrl("openshift", version)).toBe(OPENSHIFT_DOCS_URL);
    }
  });

  it("re-pins knowledge base docs links and their labels to the cluster's minor", () => {
    const kb = [
      `[OpenShift 5.0 Docs: Restoring etcd quorum](${REDIRECTING_DOCS_ROOT}5.0/administer-dr_restoring_etcd_quorum_ha)`,
      `[OpenShift Container Platform Documentation](${REDIRECTING_DOCS_ROOT}5.0/)`,
      `[DNS](${DOCS_ROOT}4.21/discover-cluster_dns_operator)`,
      "[AKS](https://learn.microsoft.com/en-us/azure/aks/)",
    ].join("\n");

    expect(pinOpenShiftDocsLinks(kb, "aro-hcp", "4.22.25").split("\n")).toEqual([
      `[OpenShift 4.22 Docs: Restoring etcd quorum](${DOCS_ROOT}4.22/administer-dr_restoring_etcd_quorum_ha)`,
      `[OpenShift Container Platform Documentation](${DOCS_ROOT}4.22/)`,
      `[DNS](${DOCS_ROOT}4.22/discover-cluster_dns_operator)`,
      "[AKS](https://learn.microsoft.com/en-us/azure/aks/)",
    ]);
    expect(pinOpenShiftDocsLinks(kb, "openshift", "4.18.6")).toContain(OPENSHIFT_DOCS_URL);
    expect(pinOpenShiftDocsLinks(kb, "openshift", "4.18.6")).not.toContain(REDIRECTING_DOCS_ROOT);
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

  it("records every catalog scenario in docs/platform-versions.md", async () => {
    const record = await readFile(join(REPO_ROOT, "docs", "platform-versions.md"), "utf8");
    for (const { scenario } of await readCatalogScenarios()) {
      expect(record, scenario.id).toContain(`\`${scenario.id}\``);
    }
  });

  it("loads the repository catalog through the validating loader", async () => {
    process.env.SCENARIO_CATALOG_DIR = SCENARIO_ROOT;
    vi.resetModules();
    const catalogModule = await import("./scenario-catalog");
    await expect(catalogModule.assertCatalogCoverage()).resolves.toBeUndefined();
  });
});
