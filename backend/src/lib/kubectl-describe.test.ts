import { describe, expect, it } from "vitest";
import { describeObject, smartLabel, tabwrite } from "./kubectl-describe";

describe("smartLabel", () => {
  it.each([
    ["apiVersion", "API Version"],
    ["uid", "UID"],
    ["providerID", "Provider ID"],
    ["vmId", "Vm Id"],
    ["diskSizeGB", "Disk Size GB"],
    ["lastTransitionTime", "Last Transition Time"],
    ["deletionGracePeriodSeconds", "Deletion Grace Period Seconds"],
    ["publicIP", "Public IP"],
    ["kind", "Kind"],
    ["machine.openshift.io/zone", "machine.openshift.io/zone"],
  ])("%s -> %s", (field, label) => {
    expect(smartLabel(field)).toBe(label);
  });
});

describe("tabwrite", () => {
  it("aligns each run of lines that has a cell, two past the widest", () => {
    expect(tabwrite("Name:\tfoo\nAPI Version:\tv1\nMetadata:\n  UID:\tabc")).toBe(
      "Name:         foo\nAPI Version:  v1\nMetadata:\n  UID:  abc",
    );
  });

  it("aligns later columns within the lines that share the earlier ones", () => {
    expect(tabwrite("  Type\tReason\tAge\n  Normal\tCreated\t5s")).toBe("  Type    Reason   Age\n  Normal  Created  5s");
  });
});

describe("describeObject", () => {
  it("prints the generic describer's layout", () => {
    expect(
      describeObject({
        apiVersion: "example.io/v1",
        kind: "Thing",
        metadata: {
          name: "a",
          namespace: "ns",
          labels: { b: "2", a: "1" },
          annotations: { "example.io/state": "on", "kubectl.kubernetes.io/last-applied-configuration": "{}" },
          uid: "u-1",
        },
        spec: { list: [{ name: "x", owner: "y" }], empty: {}, flag: false, nothing: null },
      }, []),
    ).toBe(
      [
        "Name:         a",
        "Namespace:    ns",
        "Labels:       a=1",
        "              b=2",
        "Annotations:  example.io/state: on",
        "API Version:  example.io/v1",
        "Kind:         Thing",
        "Metadata:",
        "  UID:  u-1",
        "Spec:",
        "  Empty:",
        "  Flag:  false",
        "  List:",
        "    Name:   x",
        "    Owner:  y",
        "  Nothing:  <nil>",
        "Events:     <none>",
      ].join("\n"),
    );
  });

  it("leaves the events out when they are not shown", () => {
    expect(describeObject({ kind: "Thing", metadata: { name: "a" } }, null)).not.toContain("Events:");
  });

  it("puts events in their own table", () => {
    const output = describeObject({ kind: "Thing", metadata: { name: "a" } }, [
      { type: "Normal", reason: "Created", age: "5s", from: "ctl", message: "made a" },
    ]);
    expect(output.split("\n").slice(-3)).toEqual([
      "  Type    Reason   Age   From  Message",
      "  ----    ------   ----  ----  -------",
      "  Normal  Created  5s    ctl   made a",
    ]);
  });
});
