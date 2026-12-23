import {
  OPENSHIFT_DOCS_URL,
  openshiftDocsRoots,
  openshiftDocsUrl,
} from "../platform-versions";

export type PlatformId = "openshift" | "aro-hcp" | "aks";

/**
 * Retired platform id. Saved leaderboard, session and metrics rows may still
 * carry it, so it renders read-only under LEGACY_PLATFORM_LABEL; it is never
 * selectable, generatable or accepted for a new session.
 */
export const LEGACY_PLATFORM_ID = "aro-classic";
export type LegacyPlatformId = typeof LEGACY_PLATFORM_ID;
/** Any platform id a saved row can carry. */
export type StoredPlatformId = PlatformId | LegacyPlatformId;
export const LEGACY_PLATFORM_LABEL = "ARO Classic (legacy)";

export type PrimaryClusterCli = "oc" | "kubectl";
export type ExecutableCommandType = PrimaryClusterCli | "kql";
export type CompatibleCommandType = ExecutableCommandType | "geneva";

export interface PlatformContext {
  machineNames?: string[];
  routeNames?: string[];
  clusterOperatorHints?: string[];
  guestClusterName?: string;
  hostedControlPlaneNamespace?: string;
  controlPlaneBoundaryNotes?: string[];
  nodePoolNames?: string[];
  managedResourceGroupHint?: string;
  addonContext?: string[];
}

export interface PlatformProfile {
  id: PlatformId;
  label: string;
  description: string;
  primaryCli: PrimaryClusterCli;
  secondarySurfaces: readonly ["kql", "dashboard"];
}

export interface PlatformDocumentationReference {
  label: string;
  url: string;
}

export const DEFAULT_PLATFORM_ID: PlatformId = "openshift";

export const PLATFORM_IDS = [
  "openshift",
  "aro-hcp",
  "aks",
] as const satisfies readonly PlatformId[];

export const PLATFORM_PROFILES: Record<PlatformId, PlatformProfile> = {
  openshift: {
    id: "openshift",
    label: "OpenShift",
    description:
      "Self-managed OpenShift Container Platform cluster operations on Azure.",
    primaryCli: "oc",
    secondarySurfaces: ["kql", "dashboard"],
  },
  "aro-hcp": {
    id: "aro-hcp",
    label: "ARO HCP",
    description:
      "Hosted control plane investigations with guest-cluster boundaries.",
    primaryCli: "oc",
    secondarySurfaces: ["kql", "dashboard"],
  },
  aks: {
    id: "aks",
    label: "AKS",
    description:
      "Azure Kubernetes Service investigations with node-pool terminology.",
    primaryCli: "kubectl",
    secondarySurfaces: ["kql", "dashboard"],
  },
};

export const PLATFORM_DOCUMENTATION_REFERENCES: Record<
  PlatformId,
  readonly PlatformDocumentationReference[]
> = {
  openshift: [
    {
      label: "OpenShift life cycle",
      url: "https://access.redhat.com/support/policy/updates/openshift",
    },
    {
      label: "OpenShift documentation",
      url: OPENSHIFT_DOCS_URL,
    },
    {
      label: "Red Hat Knowledgebase",
      url: "https://access.redhat.com/knowledgebase",
    },
    {
      label: "OpenShift runbooks",
      url: "https://github.com/openshift/runbooks/tree/master/alerts",
    },
  ],
  "aro-hcp": [
    {
      label: "ARO HCP lifecycle",
      url: "https://learn.microsoft.com/en-us/azure/openshift/support-lifecycle-hosted",
    },
    {
      label: "ARO HCP architecture",
      url: "https://github.com/Azure/ARO-HCP",
    },
    {
      label: "OpenShift guest-cluster documentation",
      url: OPENSHIFT_DOCS_URL,
    },
    {
      label: "Red Hat Knowledgebase",
      url: "https://access.redhat.com/knowledgebase",
    },
    {
      label: "OpenShift guest-cluster runbooks",
      url: "https://github.com/openshift/runbooks/tree/master/alerts",
    },
  ],
  aks: [
    {
      label: "AKS documentation",
      url: "https://learn.microsoft.com/en-us/azure/aks/",
    },
    {
      label: "AKS troubleshooting",
      url: "https://learn.microsoft.com/en-us/troubleshoot/azure/azure-kubernetes/",
    },
    {
      label: "AKS support policies",
      url: "https://learn.microsoft.com/en-us/azure/aks/support-policies",
    },
    {
      label: "Kubernetes documentation",
      url: "https://kubernetes.io/docs/",
    },
    {
      label: "Azure Monitor documentation",
      url: "https://learn.microsoft.com/en-us/azure/azure-monitor/",
    },
  ],
};

/**
 * Red Hat pages the OpenShift knowledge base cites under a reference's host
 * but outside its path.
 */
const OPENSHIFT_KNOWLEDGE_BASE_LINK_PREFIXES = [
  "https://access.redhat.com/solutions/",
  "https://access.redhat.com/articles/",
  "https://github.com/openshift/runbooks/blob/master/alerts/",
] as const;

/**
 * Links a reply may carry beyond the references: the OpenShift docs on every
 * minor of the platform's window, under both docs path names, and the pages
 * the knowledge base cites.
 */
const PLATFORM_DOCUMENTATION_LINK_PREFIXES: Record<PlatformId, readonly string[]> = {
  openshift: [...openshiftDocsRoots("openshift"), ...OPENSHIFT_KNOWLEDGE_BASE_LINK_PREFIXES],
  "aro-hcp": [...openshiftDocsRoots("aro-hcp"), ...OPENSHIFT_KNOWLEDGE_BASE_LINK_PREFIXES],
  aks: [],
};

/**
 * The platform's references, with the OpenShift docs link on the docs minor
 * of a `platform` cluster on `clusterVersion` (see openshiftDocsUrl).
 */
export function getPlatformDocumentationReferences(
  platform: PlatformId,
  clusterVersion?: string,
): readonly PlatformDocumentationReference[] {
  return PLATFORM_DOCUMENTATION_REFERENCES[platform].map((reference) =>
    reference.url === OPENSHIFT_DOCS_URL
      ? { ...reference, url: openshiftDocsUrl(platform, clusterVersion) }
      : reference,
  );
}

/** Stored ids, current first; the legacy id last, for read-only views. */
export const STORED_PLATFORM_IDS = [
  ...PLATFORM_IDS,
  LEGACY_PLATFORM_ID,
] as const satisfies readonly StoredPlatformId[];

export function isPlatformId(value: unknown): value is PlatformId {
  return (PLATFORM_IDS as readonly unknown[]).includes(value);
}

export function isStoredPlatformId(value: unknown): value is StoredPlatformId {
  return (STORED_PLATFORM_IDS as readonly unknown[]).includes(value);
}

/** Display label for any stored platform id, legacy included. */
export function getPlatformLabel(platform: StoredPlatformId): string {
  return platform === LEGACY_PLATFORM_ID
    ? LEGACY_PLATFORM_LABEL
    : PLATFORM_PROFILES[platform].label;
}

export function isCommandTypeCompatibleWithPlatform(
  platform: PlatformId,
  type: CompatibleCommandType,
): boolean {
  return (
    type === "kql" ||
    type === "geneva" ||
    type === PLATFORM_PROFILES[platform].primaryCli
  );
}

/**
 * Every URL isDocumentationUrlAllowedForPlatform accepts for `platform`, and
 * the paths below it. scripts/live-e2e-doc-links.mjs mirrors this list.
 */
export function getDocumentationLinkPrefixes(platform: PlatformId): string[] {
  return [
    ...PLATFORM_DOCUMENTATION_REFERENCES[platform].map((reference) => reference.url),
    ...PLATFORM_DOCUMENTATION_LINK_PREFIXES[platform],
  ];
}

export function isDocumentationUrlAllowedForPlatform(
  platform: PlatformId,
  href: string,
): boolean {
  let candidate: URL;
  try {
    candidate = new URL(href);
  } catch {
    return false;
  }

  return getDocumentationLinkPrefixes(platform).some((url) => {
    const allowed = new URL(url);
    const allowedPath = allowed.pathname.endsWith("/")
      ? allowed.pathname
      : `${allowed.pathname}/`;
    return (
      candidate.origin === allowed.origin &&
      (candidate.pathname === allowed.pathname ||
        candidate.pathname.startsWith(allowedPath))
    );
  });
}
