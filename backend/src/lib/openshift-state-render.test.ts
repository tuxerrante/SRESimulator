import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Scenario } from "../../../shared/types/game";
import {
  failedMachineNamesOf,
  kubeAge,
  matchDiagnosticCommand,
  renderOpenShiftDiagnostic,
} from "./openshift-state-render";

const NOW = Date.parse("2026-12-18T12:00:00Z");
const SCENARIOS = join(__dirname, "../../../scenarios/openshift");

function loadScenario(relative: string): Scenario {
  const raw = readFileSync(join(SCENARIOS, relative), "utf8").replace(
    /\{\{(minutesAgo|daysAgo):(\d+)\}\}/g,
    (_m, unit: string, amount: string) =>
      new Date(NOW - Number(amount) * (unit === "daysAgo" ? 86_400_000 : 60_000)).toISOString(),
  );
  return JSON.parse(raw) as Scenario;
}

const easy = loadScenario("easy/master-node-deleted.json");
const INFRA = "ocp-prod-eastus2-04-x7k2p";
const M0 = `${INFRA}-master-0`;
const M1 = `${INFRA}-master-1`;
const M2 = `${INFRA}-master-2`;

function render(command: string, scenario: Scenario | null = easy, history?: unknown[]) {
  return renderOpenShiftDiagnostic(command, scenario, { nowMs: NOW, history });
}

function out(command: string): string {
  const rendered = render(command);
  expect(rendered, command).not.toBeNull();
  return rendered!.output;
}

describe("matchDiagnosticCommand shell lines", () => {
  it.each([
    "oc get pods -n openshift-etcd | grep etcd",
    "oc get nodes; oc get machines -A",
    "oc get nodes && oc get co",
    "oc get nodes > nodes.txt",
  ])("leaves %s to the model", (command) => {
    expect(matchDiagnosticCommand(command)).toBeNull();
  });
});

describe("matchDiagnosticCommand", () => {
  it.each([
    ["oc get machines -n openshift-machine-api", "machines"],
    ["oc get machine -o wide --namespace openshift-machine-api", "machines"],
    ["oc get machines.machine.openshift.io --namespace=openshift-machine-api", "machines"],
    ["oc -n openshift-machine-api get machines", "machines"],
    ["oc get machines -A", "machines"],
    ["oc get nodes", "nodes"],
    ["oc get no -owide", "nodes"],
    ["oc get nodes -l node-role.kubernetes.io/master", "nodes"],
    ["oc get pods -n openshift-etcd", "etcd-pods"],
    ["oc --namespace=openshift-etcd get pods", "etcd-pods"],
    ["oc -nopenshift-etcd get pods", "etcd-pods"],
    ["oc get pods --namespace=openshift-etcd", "etcd-pods"],
    ["oc get pods -o wide -l app=etcd -n openshift-etcd", "etcd-pods"],
    ["oc get po -n openshift-etcd --selector=k8s-app=etcd", "etcd-pods"],
    ["oc get co", "clusteroperators"],
    ["oc get clusteroperators etcd machine-api", "clusteroperators"],
    [`oc rsh -n openshift-etcd etcd-${M0} etcdctl member list -w table`, "etcd-member-list"],
    [`oc rsh -n openshift-etcd -c etcdctl etcd-${M0} etcdctl endpoint status --cluster -w table`, "etcd-endpoint-status"],
    [`oc exec -n openshift-etcd etcd-${M0} -c etcdctl -- etcdctl endpoint health --cluster`, "etcd-endpoint-health"],
    [`oc exec -it etcd-${M1} -n openshift-etcd -- sh -c "etcdctl member list -w table"`, "etcd-member-list"],
  ])("%s -> %s", (command, kind) => {
    expect(matchDiagnosticCommand(command)?.kind ?? null).toBe(kind);
  });

  it.each([
    "oc get machines",
    "oc get machines -n openshift-machine-api -o yaml",
    "oc get pods -n openshift-monitoring",
    "oc get pods -A",
    "oc get pods -n openshift-etcd -l app=guard",
    "oc get nodes --show-labels",
    "oc describe node foo",
    "kubectl get nodes",
    `oc rsh -n openshift-etcd etcd-${M0} etcdctl member list -w json`,
    `oc rsh -n openshift-etcd etcd-${M0} etcdctl alarm list`,
    `oc rsh -n openshift-kube-apiserver etcd-${M0} etcdctl member list`,
    `oc rsh -n openshift-etcd etcd-${M0} -c etcd-metrics etcdctl member list`,
  ])("leaves %s to the model", (command) => {
    expect(matchDiagnosticCommand(command)).toBeNull();
  });
});

describe("renderOpenShiftDiagnostic on the master-node-deleted scenario", () => {
  it("builds as many machines as the scenario declares nodes", () => {
    const machines = out("oc get machines -n openshift-machine-api").split("\n").slice(1);
    expect(machines).toHaveLength(easy.clusterContext.nodeCount);
    const nodes = out("oc get nodes").split("\n").slice(1);
    expect(nodes).toHaveLength(easy.clusterContext.nodeCount - 1);
  });

  it("derives the failed machine from the alert", () => {
    expect(failedMachineNamesOf(easy)).toEqual([M2]);
  });

  it("lists master-2 as Failed and keeps the others Running", () => {
    const output = out("oc get machines -n openshift-machine-api");
    expect(output.split("\n")[0]).toMatch(/^NAME\s+PHASE\s+TYPE\s+REGION\s+ZONE\s+AGE$/);
    expect(output).toMatch(new RegExp(`^${M2}\\s+Failed\\s+Standard_D8s_v3\\s+eastus2\\s+3\\s+90d$`, "m"));
    expect(output).toMatch(new RegExp(`^${M0}\\s+Running`, "m"));
    expect(output.split("\n")).toHaveLength(9);
  });

  it("shows no node for the Failed machine in -o wide", () => {
    const output = out("oc get machines -n openshift-machine-api -o wide");
    expect(output.split("\n")[0]).toMatch(/NODE\s+PROVIDERID\s+STATE$/);
    const failedRow = output.split("\n").find((line) => line.startsWith(M2))!;
    expect(failedRow.match(new RegExp(M2, "g"))).toHaveLength(2); // name + providerID only
  });

  it("omits the deleted node from oc get nodes", () => {
    const output = out("oc get nodes -o wide");
    expect(output).not.toContain(M2);
    expect(output).toMatch(new RegExp(`^${M0}\\s+Ready\\s+control-plane,master\\s+90d\\s+v1\\.\\d+\\.\\d+\\s+10\\.0\\.0\\.6\\s`, "m"));
    expect(output).toContain("INTERNAL-IP");
    expect(render(`oc get node ${M2}`)).toEqual({
      output: `Error from server (NotFound): nodes "${M2}" not found`,
      exitCode: 1,
    });
  });

  it("filters nodes by role selector", () => {
    const output = out("oc get nodes -l node-role.kubernetes.io/worker");
    expect(output).not.toContain("master");
    expect(output.split("\n")).toHaveLength(6);
  });

  it("renders etcd static pods Running 5/5 on surviving masters only", () => {
    const output = out("oc get pods -n openshift-etcd -l app=etcd");
    expect(output.split("\n")).toEqual([
      expect.stringMatching(/^NAME\s+READY\s+STATUS\s+RESTARTS\s+AGE$/),
      expect.stringMatching(new RegExp(`^etcd-${M0}\\s+5/5\\s+Running\\s+0\\s+6d$`)),
      expect.stringMatching(new RegExp(`^etcd-${M1}\\s+5/5\\s+Running\\s+0\\s+6d$`)),
    ]);
  });

  it("lists guard and installer pods without any pod for the deleted node", () => {
    const output = out("oc get pods -n openshift-etcd -o wide");
    expect(output).toContain(`etcd-guard-${M0}`);
    expect(output).toMatch(/installer-\d+-.*Completed/);
    expect(output).not.toContain("master-2");
    expect(output).not.toMatch(/Pending|PodInitializing|CrashLoop/);
    expect(output).toMatch(new RegExp(`^etcd-${M1}\\s+5/5\\s+Running\\s+0\\s+6d\\s+10\\.0\\.0\\.7\\s+${M1}`, "m"));
  });

  it("keeps the lost member in the member list", () => {
    const output = out(`oc rsh -n openshift-etcd etcd-${M0} etcdctl member list -w table`);
    expect(output).toMatch(/\| +ID +\| STATUS +\| +NAME +\| +PEER ADDRS +\| +CLIENT ADDRS +\| IS LEARNER \|/);
    for (const name of [M0, M1, M2]) {
      expect(output).toMatch(new RegExp(`\\| [0-9a-f]{16} \\| started \\| ${name} \\|`));
    }
    const simple = out(`oc rsh -n openshift-etcd etcd-${M1} etcdctl member list`);
    expect(simple.split("\n")).toHaveLength(3);
    expect(simple).toMatch(new RegExp(`^[0-9a-f]{16}, started, ${M2}, https://10\\.0\\.0\\.8:2380, https://10\\.0\\.0\\.8:2379, false$`, "m"));
  });

  it("fails endpoint status and health for the lost member only", () => {
    const status = render(`oc exec -n openshift-etcd etcd-${M1} -- etcdctl endpoint status --cluster -w table`)!;
    expect(status.exitCode).toBe(1);
    expect(status.output).toContain("Failed to get the status of endpoint https://10.0.0.8:2379");
    expect(status.output).toMatch(/https:\/\/10\.0\.0\.6:2379 .*\|\s+true \|/);
    expect(status.output).toMatch(/https:\/\/10\.0\.0\.7:2379 .*\|\s+false \|/);
    expect(status.output).toMatch(/command terminated with exit code 1$/);

    const health = render(`oc rsh -n openshift-etcd etcd-${M0} etcdctl endpoint health --cluster`)!;
    expect(health.exitCode).toBe(1);
    expect(health.output).toContain("https://10.0.0.6:2379 is healthy");
    expect(health.output).toContain("https://10.0.0.7:2379 is healthy");
    expect(health.output).toContain("https://10.0.0.8:2379 is unhealthy: failed to commit proposal: context deadline exceeded");
    expect(health.output).toContain("Error: unhealthy cluster");
  });

  it("cannot rsh into the deleted master's etcd pod", () => {
    expect(render(`oc rsh -n openshift-etcd etcd-${M2} etcdctl member list -w table`)).toEqual({
      output: `Error from server (NotFound): pods "etcd-${M2}" not found`,
      exitCode: 1,
    });
  });

  it("degrades only the etcd cluster operator", () => {
    const output = out("oc get co");
    expect(output.split("\n")[0]).toMatch(/^NAME\s+VERSION\s+AVAILABLE\s+PROGRESSING\s+DEGRADED\s+SINCE\s+MESSAGE$/);
    expect(output).toMatch(new RegExp(`^etcd\\s+5\\.0\\.4\\s+True\\s+False\\s+True\\s+6d\\s+EtcdMembersDegraded: 2 of 3 members are available, ${M2} is unhealthy$`, "m"));
    expect(output).toMatch(/^machine-api\s+5\.0\.4\s+True\s+False\s+False\s+6d$/m);
    expect(output.match(/\s+True\s+False\s+True\s/g)).toHaveLength(1);
    expect(render("oc get co nope")?.exitCode).toBe(1);
  });

  it("supports -o name and --no-headers", () => {
    expect(out("oc get nodes -o name").split("\n")[0]).toBe(`node/${M0}`);
    expect(out("oc get co --no-headers").split("\n")[0]).toMatch(/^authentication\s/);
  });

  it("is deterministic for the same scenario and command", () => {
    const commands = [
      "oc get machines -n openshift-machine-api -o wide",
      `oc rsh -n openshift-etcd etcd-${M0} etcdctl endpoint status --cluster -w table`,
      `oc rsh -n openshift-etcd etcd-${M0} etcdctl endpoint health --cluster -w table`,
    ];
    for (const command of commands) {
      expect(render(command)).toEqual(render(command));
    }
  });

  it("agrees across commands: etcd pods, members and nodes name the same masters", () => {
    const nodes = out("oc get nodes -l node-role.kubernetes.io/master")
      .split("\n").slice(1).map((line) => line.split(/\s+/)[0]);
    const pods = out("oc get pods -n openshift-etcd -l app=etcd")
      .split("\n").slice(1).map((line) => line.split(/\s+/)[0].replace(/^etcd-/, ""));
    const healthy = out(`oc rsh -n openshift-etcd etcd-${M0} etcdctl endpoint status --cluster`)
      .split("\n").filter((line) => line.startsWith("https://")).length;
    expect(nodes).toEqual([M0, M1]);
    expect(pods).toEqual(nodes);
    expect(healthy).toBe(nodes.length);
  });

  it("hands back to the model once history mutated state", () => {
    expect(render("oc get machines -n openshift-machine-api", easy, [
      { command: `oc delete machine ${M2} -n openshift-machine-api`, output: "deleted" },
    ])).toBeNull();
    expect(render("oc get machines -n openshift-machine-api", easy, [
      { command: "oc get nodes", output: "" },
    ])).not.toBeNull();
  });

  it.each([
    `oc -n openshift-machine-api delete machine ${M2}`,
    `oc --namespace=openshift-machine-api delete machine ${M2}`,
    `oc get nodes; oc delete machine ${M2} -n openshift-machine-api`,
    `oc --context prod delete machine ${M2} -n openshift-machine-api`,
    `oc --kubeconfig /tmp/config delete machine ${M2} -n openshift-machine-api`,
    "oc rollout restart deployment/x -n y",
    "oc adm drain node-1",
  ])("treats %s as a state change", (command) => {
    expect(render("oc get machines -n openshift-machine-api", easy, [{ command }])).toBeNull();
  });

  it.each(["oc rollout status deployment/x", "oc rollout history deployment/x", "oc adm top nodes"])(
    "keeps rendering after read-only %s",
    (command) => {
      expect(render("oc get nodes", easy, [{ command }])).not.toBeNull();
    },
  );

  it("honours the client's session-wide mutation flag beyond the history window", () => {
    const cmd = "oc get machines -n openshift-machine-api";
    expect(renderOpenShiftDiagnostic(cmd, easy, { nowMs: NOW, history: [], stateMutated: true })).toBeNull();
    expect(renderOpenShiftDiagnostic(cmd, easy, { nowMs: NOW, history: [], stateMutated: false })).not.toBeNull();
  });
});

describe("renderOpenShiftDiagnostic gating", () => {
  it.each(["hard/etcd-quorum-loss.json", "medium/mco-permissions-drift.json"])(
    "leaves %s to the model",
    (file) => {
      expect(render("oc get nodes", loadScenario(file))).toBeNull();
    },
  );

  it("needs a scenario with machine names", () => {
    expect(render("oc get nodes", null)).toBeNull();
    expect(render("oc get nodes", { ...easy, platformContext: {} })).toBeNull();
  });
});

describe("kubeAge", () => {
  it.each([
    [90_000, "90s"],
    [5 * 60_000 + 30_000, "5m30s"],
    [178 * 60_000, "178m"],
    [5 * 3_600_000 + 7 * 60_000, "5h7m"],
    [30 * 3_600_000, "30h"],
    [6 * 86_400_000 + 3 * 3_600_000, "6d3h"],
    [90 * 86_400_000, "90d"],
  ])("%d ms -> %s", (elapsed, age) => {
    expect(kubeAge(NOW - elapsed, NOW)).toBe(age);
  });
});
