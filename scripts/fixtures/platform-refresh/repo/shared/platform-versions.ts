// Same shape as the real shared/platform-versions.ts, invented versions.
const defineWindow = <T>(window: T): T => window;

export const PLATFORM_VERSION_CHECK = {
  verifiedOn: "2029-12-01",
  reviewBy: "2030-03-01",
} as const;

export const PLATFORM_VERSION_WINDOWS = {
  openshift: defineWindow({
    product: "OpenShift",
    minors: ["8.1", "8.2", "9.0"],
    sampleUpgrade: { from: "9.0.3", to: "9.0.4" },
    sources: ["https://example.com/openshift"],
  }),
  "aro-hcp": defineWindow({
    product: "OpenShift",
    minors: ["8.1", "8.2", "9.0"],
    sampleUpgrade: { from: "8.2.5", to: "8.2.6" },
    sources: ["https://example.com/hcp"],
  }),
  aks: defineWindow({
    product: "Kubernetes",
    minors: ["1.61", "1.62", "1.63"],
    sampleUpgrade: { from: "1.62.3", to: "1.62.5" },
    sources: ["https://example.com/aks"],
  }),
};
