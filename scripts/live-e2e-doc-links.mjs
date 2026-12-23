// The links the chat renders as clickable, per platform, for
// scripts/playwright-live-e2e.mjs. Mirrors getDocumentationLinkPrefixes in
// shared/types/platform.ts, which the script cannot import as plain node; the
// window minors and the default docs version are read from
// shared/platform-versions.ts so this file repeats no version.
// backend/src/lib/live-e2e-doc-links.test.ts fails when the two drift.
import { readFileSync } from "node:fs";

const versionsSource = readFileSync(
  new URL("../shared/platform-versions.ts", import.meta.url),
  "utf8",
);

function match(pattern, what) {
  const found = pattern.exec(versionsSource);
  if (!found) {
    throw new Error(`could not read ${what} from shared/platform-versions.ts`);
  }
  return found[1];
}

const defaultDocsVersion = match(
  /^const OPENSHIFT_DOCS_VERSION = "([0-9]+\.[0-9]+)";$/m,
  "OPENSHIFT_DOCS_VERSION",
);

function windowMinors(platform) {
  const minors = match(
    new RegExp(`^  "?${platform}"?: defineWindow\\(\\{[^}]*?minors: \\[([^\\]]*)\\]`, "m"),
    `the ${platform} window minors`,
  );
  return [...minors.matchAll(/"([0-9]+\.[0-9]+)"/g)].map((found) => found[1]);
}

const DOCS_BASE = "https://docs.redhat.com/en/documentation/";
const DOCS_PRODUCTS = ["openshift_container_platform", "red_hat_openshift"];

function openshiftDocsRoots(platform) {
  return [...new Set([...windowMinors(platform), defaultDocsVersion])].flatMap((minor) =>
    DOCS_PRODUCTS.map((product) => `${DOCS_BASE}${product}/${minor}/`),
  );
}

const OPENSHIFT_KNOWLEDGE_BASE_LINK_PREFIXES = [
  "https://access.redhat.com/solutions/",
  "https://access.redhat.com/articles/",
  "https://github.com/openshift/runbooks/blob/master/alerts/",
];

const OPENSHIFT_DOCS_URL = `${DOCS_BASE}${DOCS_PRODUCTS[0]}/${defaultDocsVersion}/`;

export const allowedDocumentationLinks = {
  openshift: [
    "https://access.redhat.com/support/policy/updates/openshift",
    OPENSHIFT_DOCS_URL,
    "https://access.redhat.com/knowledgebase",
    "https://github.com/openshift/runbooks/tree/master/alerts",
    ...openshiftDocsRoots("openshift"),
    ...OPENSHIFT_KNOWLEDGE_BASE_LINK_PREFIXES,
  ],
  "aro-hcp": [
    "https://learn.microsoft.com/en-us/azure/openshift/support-lifecycle-hosted",
    "https://github.com/Azure/ARO-HCP",
    OPENSHIFT_DOCS_URL,
    "https://access.redhat.com/knowledgebase",
    "https://github.com/openshift/runbooks/tree/master/alerts",
    ...openshiftDocsRoots("aro-hcp"),
    ...OPENSHIFT_KNOWLEDGE_BASE_LINK_PREFIXES,
  ],
  aks: [
    "https://learn.microsoft.com/en-us/azure/aks/",
    "https://learn.microsoft.com/en-us/troubleshoot/azure/azure-kubernetes/",
    "https://learn.microsoft.com/en-us/azure/aks/support-policies",
    "https://kubernetes.io/docs/",
    "https://learn.microsoft.com/en-us/azure/azure-monitor/",
  ],
};

/** Same rule as isDocumentationUrlAllowedForPlatform. */
export function isAllowedReference(platform, href) {
  let candidate;
  try {
    candidate = new URL(href);
  } catch {
    return false;
  }
  return allowedDocumentationLinks[platform].some((allowedHref) => {
    const allowed = new URL(allowedHref);
    const prefix = allowed.pathname.endsWith("/")
      ? allowed.pathname
      : `${allowed.pathname}/`;
    return (
      candidate.origin === allowed.origin &&
      (candidate.pathname === allowed.pathname ||
        candidate.pathname.startsWith(prefix))
    );
  });
}
