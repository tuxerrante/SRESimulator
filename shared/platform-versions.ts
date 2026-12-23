import type { PlatformId } from "./types/platform";

// Versions of the simulated platforms (OpenShift, ARO HCP, AKS) that the
// game may show: scenario catalog ranges, the generator prompt, the mock AI,
// the README demo and the OpenShift docs links all read them from here.
// This is game content, not an infrastructure pin: the k3s and Traefik pins
// that run the game live in versions.env.
//
// A minor is in a window when it is installable or upgradable on the day of
// the check and its end of life (the latest channel, EUS included) falls after
// PLATFORM_VERSION_CHECK.reviewBy, so the window stays valid until the next
// review. docs/platform-versions.md records the evidence for every value and
// the per-scenario ranges; scripts/game-platform-versions.test.sh fails when
// a platform version is hard-coded anywhere else.

/** When the windows were read from the upstream pages, and when to re-read them. */
export const PLATFORM_VERSION_CHECK = {
  verifiedOn: "2026-12-13",
  reviewBy: "2027-03-13",
} as const;

/**
 * A plain interval of minors, bounds included. Scenario validVersions use
 * this shape; only platform windows list their minors.
 */
export interface VersionRange {
  /** Oldest supported minor, as MAJOR.MINOR. */
  min: string;
  /** Newest supported minor, as MAJOR.MINOR. */
  max: string;
}

export interface PlatformVersionWindow extends VersionRange {
  /**
   * Every supported minor, oldest first; min and max are its ends. Only these
   * are accepted, so a window that crosses a major (4.22 to 5.0) does not
   * accept 4.23 or 4.99.
   */
  minors: readonly string[];
  /** Name of the versioned product as a player sees it. */
  product: string;
  /** Two consecutive patch releases that exist upstream, for mock and demo data. */
  sampleUpgrade: { from: string; to: string };
  /** Upstream pages the window was read from on PLATFORM_VERSION_CHECK.verifiedOn. */
  sources: readonly string[];
}

type WindowDefinition = Omit<PlatformVersionWindow, "min" | "max">;

function defineWindow(definition: WindowDefinition): PlatformVersionWindow {
  const { minors } = definition;
  return { ...definition, min: minors[0], max: minors[minors.length - 1] };
}

export const PLATFORM_VERSION_WINDOWS: Record<PlatformId, PlatformVersionWindow> = {
  openshift: defineWindow({
    product: "OpenShift",
    minors: ["4.21", "4.22", "5.0"],
    sampleUpgrade: { from: "5.0.3", to: "5.0.4" },
    sources: [
      "https://access.redhat.com/support/policy/updates/openshift",
      "https://access.redhat.com/product-life-cycles/api/v1/products?name=OpenShift%20Container%20Platform%205",
      "https://docs.redhat.com/en/documentation/red_hat_openshift/5.0/whats_new-rn_ocp_about_this_release",
    ],
  }),
  "aro-hcp": defineWindow({
    product: "OpenShift",
    minors: ["4.20", "4.21", "4.22", "5.0"],
    sampleUpgrade: { from: "4.22.24", to: "4.22.25" },
    sources: [
      "https://learn.microsoft.com/en-us/azure/openshift/support-lifecycle-hosted",
      "https://learn.microsoft.com/en-us/azure/openshift/azure-redhat-openshift-release-notes",
      "https://docs.redhat.com/en/documentation/red_hat_openshift/4.22/whats_new-rn_ocp_about_this_release",
    ],
  }),
  aks: defineWindow({
    product: "Kubernetes",
    minors: ["1.35", "1.36", "1.37"],
    sampleUpgrade: { from: "1.36.3", to: "1.36.5" },
    sources: [
      "https://learn.microsoft.com/en-us/azure/aks/supported-kubernetes-versions",
      "https://github.com/Azure/AKS/releases",
    ],
  }),
};

/**
 * Kubernetes minor each OpenShift minor ships, from the "About this release"
 * page of each release's notes, for node VERSION columns.
 */
const OPENSHIFT_KUBERNETES_MINORS: Readonly<Record<string, string>> = {
  "4.20": "1.33",
  "4.21": "1.34",
  "4.22": "1.35",
  "5.0": "1.36",
};

/**
 * OpenShift docs version the knowledge base links are written against, and
 * the version a docs link uses when the cluster version is not in a window.
 */
const OPENSHIFT_DOCS_VERSION = "5.0";

/**
 * Path names docs.redhat.com serves OpenShift docs under: the canonical one
 * first, then the one that 301-redirects to it.
 */
const OPENSHIFT_DOCS_PRODUCTS = ["openshift_container_platform", "red_hat_openshift"] as const;
const OPENSHIFT_DOCS_BASE = "https://docs.redhat.com/en/documentation/";
const OPENSHIFT_DOCS_LINK_VERSION =
  /(docs\.redhat\.com\/en\/documentation\/)(?:openshift_container_platform|red_hat_openshift)\/\d+\.\d+(?![\d.])/g;
const OPENSHIFT_DOCS_LABEL_VERSION = /\bOpenShift \d+\.\d+ Docs\b/g;

interface ParsedVersion {
  major: number;
  minor: number;
}

const VERSION_PATTERN = /^v?(\d+)\.(\d+)(?:\.\d+)?(?:[+-][0-9A-Za-z.+-]*)?$/;

function parseMinor(version: string): ParsedVersion | null {
  const match = VERSION_PATTERN.exec(version.trim());
  if (!match) {
    return null;
  }
  return { major: Number(match[1]), minor: Number(match[2]) };
}

function compareMinor(left: ParsedVersion, right: ParsedVersion): number {
  return left.major - right.major || left.minor - right.minor;
}

/**
 * True when `version` (MAJOR.MINOR, MAJOR.MINOR.PATCH, an optional leading
 * `v` and build suffix) has a minor inside `range`, bounds included, and is
 * one of the window's minors when `range` is a platform window.
 */
export function isVersionInRange(
  version: string,
  range: VersionRange | PlatformVersionWindow,
): boolean {
  const parsed = parseMinor(version);
  const min = parseMinor(range.min);
  const max = parseMinor(range.max);
  if (!parsed || !min || !max) {
    return false;
  }
  if (compareMinor(parsed, min) < 0 || compareMinor(parsed, max) > 0) {
    return false;
  }
  return (
    !("minors" in range) ||
    range.minors.some((minor) => {
      const listed = parseMinor(minor);
      return listed !== null && compareMinor(parsed, listed) === 0;
    })
  );
}

/** True when `inner` is a well-formed range that lies inside `outer`. */
export function isRangeWithin(
  inner: VersionRange,
  outer: VersionRange | PlatformVersionWindow,
): boolean {
  const min = parseMinor(inner.min);
  const max = parseMinor(inner.max);
  return (
    min !== null &&
    max !== null &&
    compareMinor(min, max) <= 0 &&
    isVersionInRange(inner.min, outer) &&
    isVersionInRange(inner.max, outer)
  );
}

/**
 * Kubernetes minor a cluster on `version` runs: the version's own minor on
 * AKS, the shipped Kubernetes minor on OpenShift. Null when the version does
 * not parse or the OpenShift minor has no known mapping.
 */
export function kubernetesMinorOf(platform: PlatformId, version: string): string | null {
  const parsed = parseMinor(version);
  if (!parsed) {
    return null;
  }
  const minor = `${parsed.major}.${parsed.minor}`;
  if (PLATFORM_VERSION_WINDOWS[platform].product === "Kubernetes") {
    return minor;
  }
  return OPENSHIFT_KUBERNETES_MINORS[minor] ?? null;
}

export function formatVersionRange(range: VersionRange | PlatformVersionWindow): string {
  if ("minors" in range && range.minors.length > 1) {
    return `${range.minors.slice(0, -1).join(", ")} or ${range.minors[range.minors.length - 1]}`;
  }
  return range.min === range.max ? range.min : `${range.min} to ${range.max}`;
}

/**
 * Docs minor for a `platform` cluster on `clusterVersion`: its MAJOR.MINOR
 * when that is in the platform's window, else OPENSHIFT_DOCS_VERSION.
 */
function openshiftDocsVersion(platform: PlatformId, clusterVersion?: string): string {
  const parsed = clusterVersion ? parseMinor(clusterVersion) : null;
  const minor = parsed ? `${parsed.major}.${parsed.minor}` : null;
  const { minors, product } = PLATFORM_VERSION_WINDOWS[platform];
  return minor && product === "OpenShift" && minors.includes(minor)
    ? minor
    : OPENSHIFT_DOCS_VERSION;
}

/**
 * Canonical docs.redhat.com URL of `topic` (a slug such as
 * `troubleshoot-cpmso_checking_status_troubleshoot`, or empty for the docs
 * home) on the docs minor of a `platform` cluster on `clusterVersion`.
 */
export function openshiftDocsUrl(
  platform: PlatformId,
  clusterVersion?: string,
  topic = "",
): string {
  return `${OPENSHIFT_DOCS_BASE}${OPENSHIFT_DOCS_PRODUCTS[0]}/${openshiftDocsVersion(platform, clusterVersion)}/${topic}`;
}

export const OPENSHIFT_DOCS_URL = `${OPENSHIFT_DOCS_BASE}${OPENSHIFT_DOCS_PRODUCTS[0]}/${OPENSHIFT_DOCS_VERSION}/`;

/**
 * Every docs root an OpenShift link may start with on `platform`: both path
 * names for each minor of its window and for the default docs version.
 */
export function openshiftDocsRoots(platform: PlatformId): string[] {
  const { minors, product } = PLATFORM_VERSION_WINDOWS[platform];
  const pinned = product === "OpenShift" ? minors : [];
  return [...new Set([...pinned, OPENSHIFT_DOCS_VERSION])].flatMap((minor) =>
    OPENSHIFT_DOCS_PRODUCTS.map((product) => `${OPENSHIFT_DOCS_BASE}${product}/${minor}/`),
  );
}

/**
 * Points every OpenShift docs link in `text` (and the "OpenShift X.Y Docs"
 * labels the knowledge base gives them) at the docs minor of a `platform`
 * cluster on `clusterVersion`, on the canonical path. Topic slugs are
 * unchanged; the knowledge base topics exist under the same slug on every
 * window minor.
 */
export function pinOpenShiftDocsLinks(
  text: string,
  platform: PlatformId,
  clusterVersion?: string,
): string {
  const version = openshiftDocsVersion(platform, clusterVersion);
  return text
    .replace(OPENSHIFT_DOCS_LINK_VERSION, `$1${OPENSHIFT_DOCS_PRODUCTS[0]}/${version}`)
    .replace(OPENSHIFT_DOCS_LABEL_VERSION, `OpenShift ${version} Docs`);
}
