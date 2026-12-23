import { resolve } from "path";
import { pathToFileURL } from "url";
import { describe, expect, it } from "vitest";
import {
  PLATFORM_IDS,
  getDocumentationLinkPrefixes,
  isDocumentationUrlAllowedForPlatform,
  type PlatformId,
} from "../../../shared/types/platform";
import { openshiftDocsUrl } from "../../../shared/platform-versions";

interface LiveE2eDocLinks {
  allowedDocumentationLinks: Record<PlatformId, string[]>;
  isAllowedReference: (platform: PlatformId, href: string) => boolean;
}

// scripts/playwright-live-e2e.mjs runs as plain node and cannot import the
// shared TypeScript, so it keeps a mirror of the chat's link allowlist.
async function loadMirror(): Promise<LiveE2eDocLinks> {
  const file = pathToFileURL(resolve(__dirname, "../../../scripts/live-e2e-doc-links.mjs")).href;
  return (await import(file)) as LiveE2eDocLinks;
}

describe("live e2e documentation link mirror", () => {
  it.each(PLATFORM_IDS)("lists exactly the links the chat accepts (%s)", async (platform) => {
    const { allowedDocumentationLinks } = await loadMirror();
    expect([...new Set(allowedDocumentationLinks[platform])].sort()).toEqual(
      [...new Set(getDocumentationLinkPrefixes(platform))].sort(),
    );
  });

  it.each(PLATFORM_IDS)("judges sample links the same way as the chat (%s)", async (platform) => {
    const { isAllowedReference } = await loadMirror();
    const samples = [
      openshiftDocsUrl(platform, "4.22.25", "discover-cluster_dns_operator"),
      openshiftDocsUrl("aro-hcp", "4.20.49"),
      openshiftDocsUrl(platform).replace("openshift_container_platform", "red_hat_openshift"),
      "https://access.redhat.com/solutions/7005009",
      "https://github.com/openshift/runbooks/blob/master/alerts/cluster-etcd-operator/etcdMembersDown.md",
      "https://learn.microsoft.com/en-us/azure/aks/upgrade-cluster",
      "https://learn.microsoft.com/en-us/azure/openshift/howto-custom-dns",
      "https://example.com/docs",
      "not a url",
    ];
    for (const href of samples) {
      expect({ href, allowed: isAllowedReference(platform, href) }).toEqual({
        href,
        allowed: isDocumentationUrlAllowedForPlatform(platform, href),
      });
    }
  });
});
