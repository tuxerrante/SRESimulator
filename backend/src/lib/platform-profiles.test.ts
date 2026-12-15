import { describe, expect, it } from "vitest";
import {
  DEFAULT_PLATFORM_ID,
  LEGACY_PLATFORM_ID,
  PLATFORM_IDS,
  PLATFORM_PROFILES,
  getPlatformLabel,
  isPlatformId,
  isStoredPlatformId,
} from "../../../shared/types/platform";
import {
  getCommandScopeViolation,
  isCommandTypeAllowedForPlatform,
} from "./platform-profiles";

describe("platform profiles", () => {
  it("maps each gameplay platform to the expected primary CLI", () => {
    expect(DEFAULT_PLATFORM_ID).toBe("openshift");
    expect(PLATFORM_PROFILES.openshift.primaryCli).toBe("oc");
    expect(PLATFORM_PROFILES["aro-hcp"].primaryCli).toBe("oc");
    expect(PLATFORM_PROFILES["aks"].primaryCli).toBe("kubectl");
  });

  it("keeps the retired platform readable but never selectable", () => {
    expect(PLATFORM_IDS).not.toContain(LEGACY_PLATFORM_ID);
    expect(isPlatformId(LEGACY_PLATFORM_ID)).toBe(false);
    expect(isStoredPlatformId(LEGACY_PLATFORM_ID)).toBe(true);
    expect(getPlatformLabel(LEGACY_PLATFORM_ID)).toBe("ARO Classic (legacy)");
    expect(getPlatformLabel("openshift")).toBe("OpenShift");
  });

  it("rejects mismatched cluster CLIs while allowing kql everywhere", () => {
    expect(isCommandTypeAllowedForPlatform("openshift", "oc")).toBe(true);
    expect(isCommandTypeAllowedForPlatform("openshift", "kubectl")).toBe(
      false,
    );
    expect(isCommandTypeAllowedForPlatform("aro-hcp", "oc")).toBe(true);
    expect(isCommandTypeAllowedForPlatform("aro-hcp", "kubectl")).toBe(false);
    expect(isCommandTypeAllowedForPlatform("aks", "kubectl")).toBe(true);
    expect(isCommandTypeAllowedForPlatform("aks", "kql")).toBe(true);
  });

  it("rejects platform-exclusive resources on the wrong OpenShift path", () => {
    expect(
      getCommandScopeViolation("aro-hcp", "oc", "oc get machines -A"),
    ).toBe("OpenShift Machine API resource");
    expect(
      getCommandScopeViolation(
        "aro-hcp",
        "oc",
        "oc debug node/worker-0 -- cat /etc/machine-id",
      ),
    ).toBeNull();
    expect(
      getCommandScopeViolation(
        "aro-hcp",
        "oc",
        "oc logs deployment/machine-approver",
      ),
    ).toBeNull();
    expect(
      getCommandScopeViolation("aro-hcp", "oc", "oc get machineconfigs"),
    ).toBeNull();
    expect(
      getCommandScopeViolation(
        "openshift",
        "oc",
        "oc get hostedclusters -A",
      ),
    ).toBe("hosted control plane resource");
    expect(
      getCommandScopeViolation("aks", "kubectl", "kubectl get clusterversion"),
    ).toBe("OpenShift resource");
    expect(
      getCommandScopeViolation("aro-hcp", "oc", "oc get pods -A"),
    ).toBeNull();
  });
});
