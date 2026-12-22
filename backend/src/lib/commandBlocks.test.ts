import { describe, expect, it } from "vitest";
import { extractCommandBlocks } from "../../../shared/commandBlocks";

describe("extractCommandBlocks", () => {
  it("returns command blocks in order and skips other languages", () => {
    const content = "Try:\n```oc\noc get nodes\n```\n```bash\nls\n```\n```kql\nClusterLogs | take 5\n```";
    expect(extractCommandBlocks(content)).toEqual([
      { type: "oc", command: "oc get nodes" },
      { type: "kql", command: "ClusterLogs | take 5" },
    ]);
  });

  it("accepts an info string and trailing spaces after the language", () => {
    expect(extractCommandBlocks("```oc title\noc get co\n```")).toEqual([
      { type: "oc", command: "oc get co" },
    ]);
    expect(extractCommandBlocks("```oc \noc get co\n```")).toEqual([
      { type: "oc", command: "oc get co" },
    ]);
  });

  it("accepts CRLF line endings", () => {
    expect(extractCommandBlocks("```oc\r\noc get nodes\r\n```\r\n")).toEqual([
      { type: "oc", command: "oc get nodes" },
    ]);
  });

  it("accepts tilde fences", () => {
    expect(extractCommandBlocks("~~~kubectl\nkubectl get pods\n~~~")).toEqual([
      { type: "kubectl", command: "kubectl get pods" },
    ]);
  });

  it("strips the blockquote prefix from each line", () => {
    expect(extractCommandBlocks("> ```oc\n> oc get nodes\n> ```")).toEqual([
      { type: "oc", command: "oc get nodes" },
    ]);
  });

  it("ends a blockquoted fence with its blockquote", () => {
    expect(extractCommandBlocks("> ```oc\n> oc get nodes\n\nThen check it.")).toEqual([
      { type: "oc", command: "oc get nodes" },
    ]);
  });

  it("dedents a fence indented in a list item", () => {
    const content = "1. Check:\n   ```oc\n   oc get nodes\n   oc get co\n   ```";
    expect(extractCommandBlocks(content)).toEqual([
      { type: "oc", command: "oc get nodes\noc get co" },
    ]);
  });

  it("does not open a block on a fence with text after it inside another block", () => {
    expect(extractCommandBlocks("```bash\necho hi\n```oc\noc get nodes\n```")).toEqual([]);
    expect(extractCommandBlocks("```\nplain\n```oc\noc get nodes\n```")).toEqual([]);
  });

  it("does not open a block on a fence that is not at a line start", () => {
    expect(extractCommandBlocks("Run ```oc\noc get nodes\n```")).toEqual([]);
  });

  it("needs a closing fence as long as and of the same kind as the opening", () => {
    expect(extractCommandBlocks("````oc\noc get nodes\n```\n````")).toEqual([
      { type: "oc", command: "oc get nodes\n```" },
    ]);
    expect(extractCommandBlocks("~~~oc\noc get nodes\n```\n~~~")).toEqual([
      { type: "oc", command: "oc get nodes\n```" },
    ]);
  });

  it("skips an unclosed fence while a reply streams", () => {
    expect(extractCommandBlocks("```oc\noc get nod")).toEqual([]);
  });

  it("skips empty blocks", () => {
    expect(extractCommandBlocks("```oc\n   \n```")).toEqual([]);
  });
});
