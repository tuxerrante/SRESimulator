import { describe, expect, it } from "vitest";
import { extractInlineCommands } from "./inlineCommands";

const commandsIn = (content: string) => extractInlineCommands(content).map(({ command }) => command);

describe("extractInlineCommands", () => {
  it("finds a whole read command inside a sentence", () => {
    expect(extractInlineCommands("What does `oc get route -n web` show?")).toEqual([
      { type: "oc", command: "oc get route -n web" },
    ]);
  });

  it.each([
    "kubectl rollout status deployment/web -n shop",
    "kubectl auth can-i --list -n shop",
    "oc auth whoami",
  ])("finds `%s`, whose answer may change between runs", (code) => {
    expect(commandsIn(`Run \`${code}\` again`)).toEqual([code]);
  });

  it.each([
    "oc rollout restart deployment/web",
    "oc rollout status",
    "web",
    "spec.to",
    "oc get",
    "oc describe pod",
    "oc get pods -n",
    "oc get pod <name>",
    "oc get pod [name]",
    "oc logs $POD",
    "oc logs POD",
    "oc logs ...",
    "oc delete route shop -n web",
    "oc get pods; oc delete pod a",
    "oc get pods & oc delete pod a",
  ])("skips `%s`: not a whole command, or not a read", (code) => {
    expect(commandsIn(`Try \`${code}\` now`)).toEqual([]);
  });

  it("keeps jsonpath and pipes, also escaped in a table", () => {
    const jsonpath = "oc get route shop -o jsonpath='{.status.ingress[0].host}'";
    expect(commandsIn(`\`${jsonpath}\` or \`oc get pods -A \\| grep web\``)).toEqual([
      jsonpath,
      "oc get pods -A | grep web",
    ]);
  });

  it("ignores a hidden score marker", () => {
    expect(commandsIn("Good. [SCORE:efficiency:+1:ran `oc get nodes -o wide` first]")).toEqual([]);
  });

  it("leaves fenced blocks alone, also one still streaming", () => {
    expect(commandsIn("```oc\noc get pods -A\n```\nThen `oc get nodes -o wide`.")).toEqual([
      "oc get nodes -o wide",
    ]);
    expect(commandsIn("- ```oc\n  oc get pods -A\n  ```\n- `oc get nodes -o wide`")).toEqual([
      "oc get nodes -o wide",
    ]);
    expect(commandsIn("```text\nrun `oc get pods -A`")).toEqual([]);
  });
});
