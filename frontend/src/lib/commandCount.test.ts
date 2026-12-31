import { describe, expect, it } from "vitest";
import { chargedCommands, isKnownRead } from "./commandCount";
import type { TerminalEntry } from "@shared/types/terminal";

const entry = (command: string, mode?: TerminalEntry["mode"]): TerminalEntry => ({
  id: command, command, output: "", timestamp: 0, exitCode: 0, type: "oc", mode,
});

describe("chargedCommands", () => {
  it("charges a repeated fix, not a repeated read nor a refused command", () => {
    const fix = "oc delete machine m-2 -n openshift-machine-api";
    expect(
      chargedCommands([
        entry("oc get machines"),
        entry(" oc get machines "),
        entry(fix),
        entry(fix),
        entry("oc delete machine m-0 -n openshift-machine-api", "refused"),
      ]),
    ).toBe(3);
  });
});

describe("isKnownRead", () => {
  it("tells reads from actions", () => {
    expect(isKnownRead("oc -n openshift-machine-api get machines | grep master", "oc")).toBe(true);
    expect(isKnownRead("oc get machines -w", "oc")).toBe(false);
    expect(isKnownRead("oc debug node/m-0 -- chroot /host etcdctl endpoint health", "oc")).toBe(false);
    expect(isKnownRead("ClusterAuditLogs | take 10", "kql")).toBe(true);
  });
});
