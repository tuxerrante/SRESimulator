import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Scenario } from "../../../shared/types/game";
import { commandMutatesState } from "../../../shared/clusterStateMutation";
import {
  describeOpenShiftState,
  failedMachineNamesOf,
  kubeAge,
  matchDiagnosticCommand,
  parseMachineDeletion,
  parseMachineSetScale,
  renderOpenShiftDiagnostic,
  renderOpenShiftMutation,
  type StateMutation,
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
    "oc get machines -n openshift-machine-api -o jsonpath='{.items[*].metadata.name}'",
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

  it("keeps the Failed machine's nodeRef to its deleted Node in -o wide", () => {
    const output = out("oc get machines -n openshift-machine-api -o wide");
    expect(output.split("\n")[0]).toMatch(/NODE\s+PROVIDERID\s+STATE$/);
    const failedRow = output.split("\n").find((line) => line.startsWith(M2))!;
    expect(failedRow.match(new RegExp(M2, "g"))).toHaveLength(3); // name, NODE (status.nodeRef) and providerID
    expect(out(`oc get machine ${M2} -n openshift-machine-api -o jsonpath='{.status.nodeRef.name}'`)).toBe(M2);
    expect(out("oc get nodes")).not.toContain(M2);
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
    const version = easy.clusterContext.version.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");
    expect(output.split("\n")[0]).toMatch(/^NAME\s+VERSION\s+AVAILABLE\s+PROGRESSING\s+DEGRADED\s+SINCE\s+MESSAGE$/);
    expect(output).toMatch(new RegExp(`^etcd\\s+${version}\\s+True\\s+False\\s+True\\s+6d\\s+EtcdMembersDegraded: 2 of 3 members are available, ${M2} is unhealthy$`, "m"));
    expect(output).toMatch(new RegExp(`^machine-api\\s+${version}\\s+True\\s+False\\s+False\\s+6d$`, "m"));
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
  it.each([
    ["an alert it does not model", [{ name: "SyntheticAlert", message: "Synthetic alert." }]],
    ["etcd members down without a failed machine", [{ name: "etcdMembersDown", message: "etcd member down." }]],
  ])("leaves %s to the model", (_story, alerts) => {
    const scenario: Scenario = {
      ...easy,
      clusterContext: {
        ...easy.clusterContext,
        alerts: alerts.map((alert) => ({
          ...alert,
          severity: "warning",
          firingTime: new Date(NOW).toISOString(),
        })),
      },
    };
    expect(render("oc get nodes", scenario)).toBeNull();
  });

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

describe("parseMachineDeletion", () => {
  it.each([
    ["oc delete machine X -n openshift-machine-api", ["X"]],
    ["oc delete machines.machine.openshift.io X Y --namespace=openshift-machine-api", ["X", "Y"]],
    ["oc -n openshift-machine-api delete machine/X", ["X"]],
    ["oc delete machine/X machine/Y -n openshift-machine-api", ["X", "Y"]],
  ])("%s", (command, names) => {
    expect(parseMachineDeletion(command)).toEqual(names);
  });

  it.each([
    "oc delete machine X",
    "oc delete machine X -n default",
    "oc delete machine -l a=b -n openshift-machine-api",
    "oc delete machine --all -n openshift-machine-api",
    "oc delete node X",
    "oc delete machine X -n openshift-machine-api --wait=false",
    "oc delete machine X -n openshift-machine-api -c etcd",
    "oc delete machine X -n openshift-machine-api -o name",
    "oc delete machine/X machine/Y",
    "oc delete machine X machine/Y -n openshift-machine-api",
    "oc delete machine/X Y -n openshift-machine-api",
    "oc delete machine/X node/Y -n openshift-machine-api",
    "oc delete machine X -n openshift-machine-api && oc get nodes",
    "oc get machine X -n openshift-machine-api",
  ])("leaves %s to the model", (command) => {
    expect(parseMachineDeletion(command)).toBeNull();
  });
});

describe("state after oc delete machine", () => {
  const DELETE_FAILED = `oc delete machine ${M2} -n openshift-machine-api`;
  // Offsets in tenths of a second: the phases are a tenth of Azure's (3s, 6s, 6s).
  const at = (seconds: number) => NOW - seconds * 100;
  const mutation = (command: string, seconds: number, rendered = true): StateMutation => ({
    command,
    at: at(seconds),
    rendered,
  });
  const renderAfter = (command: string, mutations: StateMutation[]) =>
    renderOpenShiftDiagnostic(command, easy, { nowMs: NOW, mutations })?.output ?? null;
  const rows = (output: string | null) => (output ?? "").split("\n").slice(1);

  it("acknowledges the delete the way oc does", () => {
    expect(renderOpenShiftMutation(DELETE_FAILED, easy, { nowMs: NOW })).toEqual({
      output: `machine.machine.openshift.io "${M2}" deleted`,
      exitCode: 0,
    });
  });

  it("reports NotFound for an unknown machine and leaves several names to the model", () => {
    const missing = renderOpenShiftMutation(
      "oc delete machine nope -n openshift-machine-api",
      easy,
      { nowMs: NOW },
    );
    expect(missing).toEqual({
      output: 'Error from server (NotFound): machines.machine.openshift.io "nope" not found',
      exitCode: 1,
    });
    expect(
      renderOpenShiftMutation(`oc delete machine ${M2} nope -n openshift-machine-api`, easy, { nowMs: NOW }),
    ).toBeNull();
  });

  it("leaves other state changes and unmodelled history to the model", () => {
    expect(renderOpenShiftMutation("oc delete node x", easy, { nowMs: NOW })).toBeNull();
    expect(
      renderOpenShiftMutation(DELETE_FAILED, easy, {
        nowMs: NOW,
        mutations: [mutation("oc adm cordon worker-1", 60)],
      }),
    ).toBeNull();
    expect(renderAfter("oc get machines -n openshift-machine-api", [mutation("oc scale machineset a --replicas=3", 60)])).toBeNull();
  });

  it("shows Deleting right after the delete, with etcd still listing the member", () => {
    const mutations = [mutation(DELETE_FAILED, 5)];
    expect(renderAfter("oc get machines -n openshift-machine-api", mutations)).toMatch(
      new RegExp(`${M2}\\s+Deleting`),
    );
    expect(renderAfter(`oc rsh -n openshift-etcd etcd-${M0} etcdctl member list -w table`, mutations)).toContain(M2);
  });

  it("removes the Machine, then provisions a replacement that joins as a master", () => {
    const names = (output: string | null) => rows(output).map((row) => row.split(/\s+/)[0]);
    const machines = (seconds: number) =>
      renderAfter("oc get machines -n openshift-machine-api", [mutation(DELETE_FAILED, seconds)]);

    expect(machines(31)).not.toContain(M2);
    expect(rows(machines(31))).toHaveLength(8);
    // A replacement's name depends only on the Machine it replaces.
    const replacementIn = (output: string | null) =>
      names(output).find((name) => name.startsWith(`${INFRA}-`) && name.endsWith("-2") && name !== M2)!;
    const replacement = replacementIn(machines(31));
    expect(replacement).toBeDefined();
    expect(machines(31)).toMatch(new RegExp(`${replacement}\\s+Provisioning`));
    expect(machines(100)).toMatch(new RegExp(`${replacementIn(machines(100))}\\s+Provisioned`));
    expect(machines(200)).toMatch(new RegExp(`${replacementIn(machines(200))}\\s+Running`));
    expect(replacementIn(machines(31))).toBe(replacementIn(machines(200)));
    // A different delete time shifts the ages, not the names.
    expect(replacementIn(machines(31))).toBe(replacementIn(renderAfter("oc get machines -n openshift-machine-api", [mutation(DELETE_FAILED, 45)])));

    const nodes = (seconds: number) =>
      renderAfter("oc get nodes", [mutation(DELETE_FAILED, seconds)]);
    expect(nodes(100)).not.toContain(replacementIn(machines(100)));
    expect(nodes(200)).toMatch(new RegExp(`${replacementIn(machines(200))}\\s+Ready\\s+control-plane,master\\s+5s`));
    expect(rows(nodes(200))).toHaveLength(8);
    expect(rows(nodes(100))).toHaveLength(7);
  });

  it("follows the etcd member and the etcd operator through the replacement", () => {
    const mutations = (seconds: number) => [mutation(DELETE_FAILED, seconds)];
    const memberList = (seconds: number) =>
      renderAfter(`oc rsh -n openshift-etcd etcd-${M0} etcdctl member list -w table`, mutations(seconds))!;
    const etcdRow = (seconds: number) =>
      renderAfter("oc get co etcd", mutations(seconds))!.split("\n")[1];

    expect(memberList(31)).not.toContain(M2);
    expect(memberList(31).match(/started/g)).toHaveLength(2);
    expect(etcdRow(31)).toContain("True        ");
    expect(etcdRow(31)).toContain("2 of 3 members are available");
    expect(memberList(200).match(/started/g)).toHaveLength(3);
    expect(etcdRow(200)).not.toContain("EtcdMembersDegraded");
    const pods = renderAfter("oc get pods -n openshift-etcd", mutations(200))!;
    expect(pods.match(/^etcd-guard-/gm)).toHaveLength(3);
  });

  it("replaces a deleted healthy worker and cordons it while it drains", () => {
    const worker = `${INFRA}-worker-eastus21-6k9vq`;
    const command = `oc delete machine ${worker} -n openshift-machine-api`;
    const during = renderAfter("oc get nodes", [mutation(command, 10)])!;
    expect(during).toMatch(new RegExp(`${worker}\\s+Ready,SchedulingDisabled\\s+worker`));
    const after = renderAfter("oc get nodes", [mutation(command, 200)])!;
    expect(after).not.toContain(worker);
    expect(after).toMatch(new RegExp(`${INFRA}-worker-eastus21-\\w{5}\\s+Ready\\s+worker\\s+8s`));
    expect(rows(after)).toHaveLength(7);
  });

  it("can delete the replacement while it provisions", () => {
    const first = renderAfter("oc get machines -n openshift-machine-api", [mutation(DELETE_FAILED, 50)])!;
    const replacement = first.split("\n").map((row) => row.split(/\s+/)[0]).find((n) => n.endsWith("-2") && n !== M2)!;
    const second = `oc delete machine ${replacement} -n openshift-machine-api`;
    const out = renderAfter("oc get machines -n openshift-machine-api", [
      mutation(DELETE_FAILED, 50),
      mutation(second, 10),
    ])!;
    expect(out).toMatch(new RegExp(`${replacement}\\s+Deleting`));
  });

  it("does not model deleting a healthy master while another is lost", () => {
    const command = `oc delete machine ${M0} -n openshift-machine-api`;
    expect(renderOpenShiftMutation(command, easy, { nowMs: NOW })).toBeNull();
    // A replayed list that holds one is not rendered either.
    expect(renderAfter("oc get machines -n openshift-machine-api", [mutation(command, 5)])).toBeNull();
    // Nor while the replacement for the lost master is still joining.
    expect(
      renderOpenShiftMutation(command, easy, {
        nowMs: NOW,
        mutations: [mutation(DELETE_FAILED, 100)],
      }),
    ).toBeNull();
  });

  it("does not model replacing a lost master when another master is lost too", () => {
    const twoLost: Scenario = {
      ...easy,
      platformContext: {
        ...easy.platformContext!,
        machineNames: [...new Set([...(easy.platformContext?.machineNames ?? []), M1])],
      },
      clusterContext: {
        ...easy.clusterContext,
        alerts: [
          ...easy.clusterContext.alerts,
          {
            ...easy.clusterContext.alerts.find((alert) => alert.name === "MachineWithNoRunningPhase")!,
            message: `Machine ${M1} is in phase: Failed`,
          },
        ],
      },
    };
    // The renderer models the loss itself, but a replacement could not join
    // with one reachable voter.
    expect(renderOpenShiftDiagnostic("oc get machines -n openshift-machine-api", twoLost, { nowMs: NOW })).not.toBeNull();
    expect(renderOpenShiftMutation(DELETE_FAILED, twoLost, { nowMs: NOW })).toBeNull();
  });

  it("keeps etcd available while a healthy master is replaced after the lost one rejoined", () => {
    const deleteHealthy = `oc delete machine ${M0} -n openshift-machine-api`;
    const mutations = [mutation(DELETE_FAILED, 400), mutation(deleteHealthy, 5)];
    expect(renderOpenShiftMutation(deleteHealthy, easy, { nowMs: NOW, mutations: [mutation(DELETE_FAILED, 400)] })).not.toBeNull();
    // The cordoned master still has its Node and its member.
    expect(renderAfter("oc get co etcd", mutations)).not.toContain("EtcdMembersDegraded");
    expect(
      renderAfter(`oc rsh -n openshift-etcd etcd-${M1} etcdctl member list -w table`, mutations)!.match(/started/g),
    ).toHaveLength(3);
    expect(renderAfter("oc get nodes", mutations)).toMatch(new RegExp(`${M0}\\s+Ready,SchedulingDisabled`));
  });

  it("keeps the IPs of existing etcd pods while another master joins", () => {
    const ips = (seconds: number) =>
      Object.fromEntries(
        renderAfter("oc get pods -n openshift-etcd -o wide", [mutation(DELETE_FAILED, seconds)])!
          .split("\n")
          .slice(1)
          .map((row) => row.split(/\s+/))
          .filter(([name]) => name.includes(M0) || name.includes(M1))
          .map(([name, , , , , ip]) => [name, ip]),
      );
    expect(Object.keys(ips(40))).not.toHaveLength(0);
    expect(ips(200)).toMatchObject(ips(40));
  });

  it("describes the modelled state for the model", () => {
    expect(describeOpenShiftState(easy, { nowMs: NOW, mutations: [] })).toContain(M1);
    expect(describeOpenShiftState(null, { nowMs: NOW, mutations: [] })).toBeNull();
    expect(describeOpenShiftState(easy, { nowMs: NOW, mutations: [mutation("oc adm cordon w", 5, false)] })).toContain(M1);
    const described = describeOpenShiftState(easy, { nowMs: NOW, mutations: [mutation(DELETE_FAILED, 40)] })!;
    expect(described).toContain("oc get machines");
    expect(described).toContain("oc get nodes");
    expect(described).toContain("Provisioning");
    // NOW is 12:00:00Z and the delete ran 4s before it.
    expect(described).toContain(
      `Machine deletions the player ran (a machine missing from the tables below is gone; describe returns NotFound):\nmachine ${M2} deleted at 2026-12-18T11:59:56Z`,
    );
    expect(describeOpenShiftState(easy, { nowMs: NOW, mutations: [] })).not.toContain("deleted at");
  });

  it("lists each deletion that took effect once, at its first time", () => {
    const repeated = describeOpenShiftState(easy, {
      nowMs: NOW,
      mutations: [mutation(DELETE_FAILED, 40), mutation(DELETE_FAILED, 30)],
    })!;
    expect(repeated.match(/deleted at/g)).toHaveLength(1);
    expect(repeated).toContain(`machine ${M2} deleted at 2026-12-18T11:59:56Z`);
    const unknown = describeOpenShiftState(easy, {
      nowMs: NOW,
      mutations: [mutation("oc delete machine no-such-machine -n openshift-machine-api", 40)],
    })!;
    expect(unknown).not.toContain("no-such-machine");
    expect(unknown).not.toContain("Machine deletions");
  });

  it("leaves a delete the model answered to the model", () => {
    expect(
      renderAfter("oc get machines -n openshift-machine-api", [mutation(DELETE_FAILED, 60, false)]),
    ).toBeNull();
  });

  it("describes the deletions before the first the model answered", () => {
    const described = describeOpenShiftState(easy, {
      nowMs: NOW,
      mutations: [mutation(DELETE_FAILED, 100), mutation("oc adm cordon w", 50, false)],
    });
    expect(described).toContain("Provisioned");
  });

  it("ages a replacement master's pods from its Node, not from the upgrade", () => {
    const pods = renderAfter("oc get pods -n openshift-etcd", [mutation(DELETE_FAILED, 200)])!;
    const replacementRows = pods.split("\n").filter((row) => new RegExp(`${INFRA}-master-[a-z0-9]{5}-2`).test(row));
    expect(replacementRows.length).toBeGreaterThan(0);
    for (const row of replacementRows) expect(row).toMatch(/\s5s$/);
    expect(pods).toMatch(new RegExp(`etcd-${M0}\\s+5/5\\s+Running\\s+0\\s+6d`));
  });

  it("agrees between etcd operator and member list while the replacement joins", () => {
    const co = (seconds: number) => renderAfter("oc get co etcd", [mutation(DELETE_FAILED, seconds)])!;
    expect(co(100)).toContain("2 of 3 members are available");
    expect(co(100)).toContain("has not joined etcd yet");
    expect(co(100)).not.toContain("is unhealthy");
    expect(co(40)).toContain("2 of 3 members are available");
  });

  it("never lowers the raft term while a member is replaced", () => {
    const term = (seconds: number) => {
      const out = renderAfter(
        `oc rsh -n openshift-etcd etcd-${M0} etcdctl endpoint status --cluster -w table`,
        [mutation(DELETE_FAILED, seconds)],
      )!;
      return Number(out.split("\n").find((row) => row.startsWith("|") && row.includes("https://"))!.split("|")[7]);
    };
    expect(term(100)).toBe(term(200));
    expect(term(100)).toBe(term(10));
    // The leader holds while a member joins.
    const leaderRow = (seconds: number) =>
      renderAfter(`oc rsh -n openshift-etcd etcd-${M0} etcdctl endpoint status --cluster -w table`, [
        mutation(DELETE_FAILED, seconds),
      ])!
        .split("\n")
        .find((row) => row.includes("true"))!
        .split("|")[2];
    expect(leaderRow(100)).toBe(leaderRow(200));
  });

  it("provisions a healthy master's replacement first and keeps its member until it joins", () => {
    const deleteHealthy = `oc delete machine ${M0} -n openshift-machine-api`;
    // The lost master was replaced long ago; M0 was deleted `seconds` ago.
    const after = (command: string, seconds: number) =>
      renderAfter(command, [mutation(DELETE_FAILED, seconds + 400), mutation(deleteHealthy, seconds)])!;
    const machines = (seconds: number) => after("oc get machines -n openshift-machine-api", seconds);
    const members = (seconds: number) =>
      after(`oc rsh -n openshift-etcd etcd-${M1} etcdctl member list -w table`, seconds);

    expect(machines(5)).toMatch(new RegExp(`${M0}\\s+Deleting`));
    expect(machines(5)).toMatch(/-0\s+Provisioning/);
    expect(members(100)).toContain(M0);
    expect(members(100).match(/started/g)).toHaveLength(3);
    expect(after("oc get co etcd", 100)).not.toContain("EtcdMembersDegraded");
    // Once the replacement's member joins, M0 leaves etcd and then the fleet.
    expect(members(125)).not.toContain(M0);
    expect(members(125).match(/started/g)).toHaveLength(3);
    expect(machines(125)).toMatch(new RegExp(`${M0}\\s+Deleting`));
    // Having left etcd it has drained: no Node, no etcd pod, no duplicate IP.
    expect(after("oc get nodes", 125)).not.toContain(M0);
    expect(after("oc get pods -n openshift-etcd", 125)).not.toContain(`etcd-${M0}`);
    expect(machines(160)).not.toContain(M0);
  });

  it("keeps a healthy master's member until a replacement actually joins", () => {
    const deleteHealthy = `oc delete machine ${M0} -n openshift-machine-api`;
    const firstReplacement = rows(
      renderAfter("oc get machines -n openshift-machine-api", [mutation(DELETE_FAILED, 410), mutation(deleteHealthy, 10)]),
    )
      .map((row) => row.split(/\s+/)[0])
      .find((name) => name.endsWith("-0") && name !== M0)!;
    // The first replacement is deleted 10s in, before it joins.
    const members = (seconds: number) =>
      renderAfter(`oc rsh -n openshift-etcd etcd-${M1} etcdctl member list -w table`, [
        mutation(DELETE_FAILED, seconds + 400),
        mutation(deleteHealthy, seconds),
        mutation(`oc delete machine ${firstReplacement} -n openshift-machine-api`, seconds - 10),
      ])!;
    // The second replacement starts at 40s and joins at 160s.
    expect(members(125)).toContain(M0);
    expect(members(155)).toContain(M0);
    expect(members(165)).not.toContain(M0);
    expect(members(165).match(/started/g)).toHaveLength(3);
  });

  it("only raises the raft term through rolling replacements of every master", () => {
    // Lost M2 deleted at t=0, then M1 at 200s and M0 at 400s.
    const mutationsAt = (t: number) => [
      mutation(DELETE_FAILED, t),
      ...(t >= 200 ? [mutation(`oc delete machine ${M1} -n openshift-machine-api`, t - 200)] : []),
      ...(t >= 400 ? [mutation(`oc delete machine ${M0} -n openshift-machine-api`, t - 400)] : []),
    ];
    const terms: number[] = [];
    for (let t = 0; t <= 900; t += 25) {
      // Ask through any machine whose etcd pod answers at that moment.
      const names = rows(renderAfter("oc get machines -n openshift-machine-api", mutationsAt(t))).map(
        (row) => row.split(/\s+/)[0],
      );
      const status = names
        .map((name) =>
          renderAfter(`oc rsh -n openshift-etcd etcd-${name} etcdctl endpoint status --cluster -w table`, mutationsAt(t)),
        )
        .find((output) => output?.includes("https://"));
      const row = status?.split("\n").find((line) => line.startsWith("|") && line.includes("https://"));
      if (row) terms.push(Number(row.split("|")[7]));
    }
    expect(terms).toHaveLength(37);
    for (let i = 1; i < terms.length; i++) expect(terms[i]).toBeGreaterThanOrEqual(terms[i - 1]);
    expect(terms[terms.length - 1]).toBeGreaterThan(terms[0]);
  });

  it("falls back to the legacy flag when the client sends no mutation list", () => {
    expect(
      renderOpenShiftDiagnostic("oc get nodes", easy, { nowMs: NOW, stateMutated: true }),
    ).toBeNull();
    expect(renderOpenShiftDiagnostic("oc get nodes", easy, { nowMs: NOW, stateMutated: false })).not.toBeNull();
  });
});

describe("commandMutatesState", () => {
  it("treats etcdctl writes run through oc exec or rsh as state changes", () => {
    expect(commandMutatesState(`oc exec -n openshift-etcd etcd-${M0} -- etcdctl member remove 8e9e05c52164694d`)).toBe(true);
    expect(commandMutatesState(`oc rsh -n openshift-etcd etcd-${M0} etcdctl --endpoints=https://10.0.0.6:2379 member remove abc`)).toBe(true);
    expect(commandMutatesState(`oc exec etcd-${M0} -n openshift-etcd -- sh -c "etcdctl member list; etcdctl defrag"`)).toBe(true);
    expect(commandMutatesState(`oc rsh -n openshift-etcd etcd-${M0} etcdctl alarm disarm`)).toBe(true);
    expect(commandMutatesState(`oc rsh -n openshift-etcd etcd-${M0} etcdctl txn --interactive`)).toBe(true);
    expect(commandMutatesState(`oc rsh -n openshift-etcd etcd-${M0} etcdctl --endpoints https://10.0.0.6:2379 member remove abc`)).toBe(true);
    expect(commandMutatesState(`oc rsh -n openshift-etcd etcd-${M0} etcdctl -w table member remove abc`)).toBe(true);
    expect(commandMutatesState(`oc get nodes; oc exec -n openshift-etcd etcd-${M0} -- etcdctl member remove abc`)).toBe(true);
  });

  it("reads a crafted line with thousands of remote commands once", () => {
    const started = performance.now();
    expect(commandMutatesState("oc exec a -- b;".repeat(17_000))).toBe(false);
    expect(commandMutatesState(`oc rsh a ${"etcdctl ".repeat(32_000)}`)).toBe(false);
    expect(commandMutatesState(`${"oc exec a -- b;".repeat(17_000)} oc rsh a etcdctl defrag`)).toBe(true);
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  it("classifies odd etcdctl words without throwing", () => {
    for (const word of ["toString", "constructor", "__proto__", "hasOwnProperty"]) {
      expect(commandMutatesState(`oc rsh -n openshift-etcd etcd-${M0} etcdctl ${word}`)).toBe(false);
      expect(commandMutatesState(`oc rsh -n openshift-etcd etcd-${M0} etcdctl ${word} remove`)).toBe(false);
    }
  });

  it("keeps etcdctl reads through oc exec or rsh read-only", () => {
    expect(commandMutatesState(`oc rsh -n openshift-etcd etcd-${M0} etcdctl member list -w table`)).toBe(false);
    expect(commandMutatesState(`oc exec -n openshift-etcd etcd-${M0} -- etcdctl endpoint status --cluster -w table`)).toBe(false);
    expect(commandMutatesState(`oc exec -n openshift-etcd etcd-${M0} -- etcdctl alarm list`)).toBe(false);
    expect(commandMutatesState("oc get pods -n openshift-etcd")).toBe(false);
  });
});

describe("named Machine gets in other output formats", () => {
  const worker = () =>
    out("oc get machines -n openshift-machine-api -o name")
      .split("\n")
      .map((line) => line.replace("machine.machine.openshift.io/", ""))
      .find((name) => name.includes("-worker-"))!;

  it("answers a missing Machine with NotFound in any format", () => {
    for (const format of ["-o yaml", "-o json", "-o jsonpath='{.metadata.ownerReferences}'"]) {
      expect(render(`oc get machine ${INFRA}-worker-eastus21-zzzzz -n openshift-machine-api ${format}`)).toEqual({
        output: `Error from server (NotFound): machines.machine.openshift.io "${INFRA}-worker-eastus21-zzzzz" not found`,
        exitCode: 1,
      });
    }
  });

  it("renders a worker's MachineSet owner and a master's ControlPlaneMachineSet", () => {
    const name = worker();
    const owners = JSON.parse(
      out(`oc get machine ${name} -n openshift-machine-api -o jsonpath='{.metadata.ownerReferences}'`),
    );
    expect(owners).toEqual([
      expect.objectContaining({ kind: "MachineSet", name: name.replace(/-[a-z0-9]{5}$/, ""), controller: true }),
    ]);
    expect(out(`oc get machine ${M0} -n openshift-machine-api -o jsonpath="{.metadata.ownerReferences[0].kind}"`)).toBe(
      "ControlPlaneMachineSet",
    );
    expect(out(`oc get machine ${name} -n openshift-machine-api -ojsonpath={.status.phase}`)).toBe("Running");
  });

  it("leaves other templates and formats of an existing Machine to the model", () => {
    expect(render(`oc get machine ${M0} -n openshift-machine-api -o jsonpath='{.status.phase}' -w`)).toBeNull();
    expect(render(`oc get machine ${M0} -n openshift-machine-api -o jsonpath='{.metadata.name} {.status.phase}'`)).toBeNull();
    expect(
      render("oc get machines -n openshift-machine-api -o jsonpath='{range .items[*]}{.metadata.name} {.status.phase}{end}'"),
    ).toBeNull();
    expect(render(`oc get machine ${M0} -n openshift-machine-api -o yaml`)).toBeNull();
    expect(render(`oc get machine ${M0} -n openshift-machine-api -o jsonpath='{.spec.providerSpec}'`)).toBeNull();
  });
});

describe("MachineSets", () => {
  const W = `${INFRA}-worker-eastus21-a1b2c`;
  // One worker of the eastus21 set (three Machines with the inventory's fillers) is Failed.
  const workerLost: Scenario = JSON.parse(JSON.stringify(easy));
  workerLost.platformContext!.machineNames = [M0, M1, M2, W];
  workerLost.clusterContext.alerts = [
    { name: "MachineWithNoRunningPhase", severity: "warning", message: `machine ${W} is in phase: Failed`, firingTime: "{{minutesAgo:120}}" },
    { name: "MachineWithoutValidNode", severity: "warning", message: `machine ${W} does not have valid node reference`, firingTime: "{{minutesAgo:119}}" },
  ] as Scenario["clusterContext"]["alerts"];
  const SET = `${INFRA}-worker-eastus21`;
  const SCALE = `oc scale machineset ${SET} --replicas=4 -n openshift-machine-api`;
  const renderAt = (command: string, mutations: StateMutation[] = []) =>
    renderOpenShiftDiagnostic(command, workerLost, { nowMs: NOW, mutations })?.output ?? null;
  const row = (output: string | null, name: string) =>
    (output ?? "").split("\n").find((line) => line.startsWith(`${name} `))?.split(/\s+/) ?? [];

  it("shows the set of a Failed worker as not ready", () => {
    expect(row(renderAt("oc get machinesets -n openshift-machine-api"), SET)).toEqual([SET, "3", "3", "2", "2", "90d"]);
  });

  it("parses only a namespaced scale with a replica count", () => {
    expect(parseMachineSetScale(SCALE)).toEqual({ machineSet: SET, replicas: 4 });
    expect(parseMachineSetScale(`oc scale machineset/${SET} --replicas 3 -n openshift-machine-api`)).toEqual({
      machineSet: SET,
      replicas: 3,
    });
    expect(parseMachineSetScale(`oc scale machineset ${SET} --replicas=2`)).toBeNull();
    expect(parseMachineSetScale(`oc scale deployment foo --replicas=2 -n openshift-machine-api`)).toBeNull();
  });

  it("acknowledges a scale and reports an unknown set", () => {
    expect(renderOpenShiftMutation(SCALE, workerLost, { nowMs: NOW })).toEqual({
      output: `machineset.machine.openshift.io/${SET} scaled`,
      exitCode: 0,
    });
    expect(renderOpenShiftMutation(SCALE.replace(SET, `${SET}x`), workerLost, { nowMs: NOW })?.exitCode).toBe(1);
  });

  it("adds a provisioning Machine on scale up and keeps the Failed one", () => {
    const mutations = [{ command: SCALE, at: NOW - 2_000, rendered: true }];
    const machines = renderAt("oc get machines -n openshift-machine-api", mutations) ?? "";
    expect(row(machines, W)[1]).toBe("Failed");
    const added = machines.split("\n").filter((line) => line.split(/\s+/)[1] === "Provisioning");
    expect(added).toHaveLength(1);
    expect(added[0].startsWith(`${SET}-`)).toBe(true);
    expect(row(renderAt("oc get machinesets -n openshift-machine-api", mutations), SET).slice(1, 4)).toEqual(["4", "4", "2"]);
    // Three minutes on it has joined.
    const later = renderOpenShiftDiagnostic("oc get machinesets -n openshift-machine-api", workerLost, {
      nowMs: NOW + 150_000,
      mutations,
    })?.output ?? null;
    expect(row(later, SET).slice(1, 4)).toEqual(["4", "4", "3"]);
  });

  it("removes the Failed Machine first, then the newest, on scale down", () => {
    const up = { command: SCALE, at: NOW - 300_000, rendered: true };
    const down = { command: SCALE.replace("=4", "=2"), at: NOW - 60_000, rendered: true };
    const machines = renderAt("oc get machines -n openshift-machine-api", [up, down]) ?? "";
    expect(machines).not.toContain(W);
    expect(machines).toContain(`${SET}-6k9vq`);
    expect(row(renderAt("oc get machinesets -n openshift-machine-api", [up, down]), SET).slice(1, 4)).toEqual(["2", "2", "2"]);
  });

  it("counts a replacement still to come when a scale follows a delete", () => {
    const mutations = [
      { command: `oc delete machine ${SET}-6k9vq -n openshift-machine-api`, at: NOW - 1_000, rendered: true },
      { command: SCALE.replace("=4", "=3"), at: NOW - 500, rendered: true },
    ];
    const later = renderOpenShiftDiagnostic("oc get machinesets -n openshift-machine-api", workerLost, {
      nowMs: NOW + 30_000,
      mutations,
    })?.output ?? null;
    expect(row(later, SET).slice(1, 3)).toEqual(["3", "3"]);
  });

  it("watches: the current table, then each row as it changes", () => {
    const mutations = [{ command: SCALE, at: NOW - 2_000, rendered: true }];
    const watched = renderOpenShiftDiagnostic("oc get machines -n openshift-machine-api -w", workerLost, {
      nowMs: NOW,
      mutations,
    })!;
    expect(watched.output).toBe(renderAt("oc get machines -n openshift-machine-api", mutations));
    const added = (watched.output.split("\n").find((line) => line.includes("Provisioning")) ?? "").split(/\s+/)[0];
    // Provisioned 4s on (6s after the scale), Running 10s on; AGE alone never prints a row.
    expect(watched.watch!.events.map(({ afterMs, line }) => [afterMs, line.split(/\s+/).slice(0, 2).join(" ")])).toEqual([
      [4_000, `${added} Provisioned`],
      [10_000, `${added} Running`],
    ]);
    expect(watched.watch!.durationMs).toBe(13_000);
  });

  it("watches a session with thousands of Machines in a fraction of a second", () => {
    const machineSet = render("oc get machinesets -n openshift-machine-api -o name")!.output.split("\n")[0].split("/")[1];
    const mutations = Array.from({ length: 50 }, (_, i) => ({
      command: `oc scale machineset ${machineSet} --replicas=${i % 2 ? 0 : 99} -n openshift-machine-api`,
      at: NOW - 60_000 + i * 1_000,
      rendered: true,
    }));
    const started = performance.now();
    expect(renderOpenShiftDiagnostic("oc get machines -n openshift-machine-api -w", workerLost, { nowMs: NOW, mutations })).not.toBeNull();
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it("ends a watch on a settled cluster after a moment and keeps its options", () => {
    const settled = renderOpenShiftDiagnostic("oc get machinesets -n openshift-machine-api --watch --no-headers", workerLost, {
      nowMs: NOW,
    })!;
    expect(settled.output.startsWith("NAME")).toBe(false);
    expect(settled.watch).toEqual({ events: [], durationMs: 3_000 });
    expect(renderAt("oc get machines -n openshift-machine-api")).not.toBeNull();
    expect(render("oc get machines -n openshift-machine-api")!.watch).toBeUndefined();
  });
});

describe("oc describe machine", () => {
  const DESCRIBE = `oc describe machine ${M2} -n openshift-machine-api`;
  const DELETE = `oc delete machine ${M2} -n openshift-machine-api`;
  const field = (output: string, label: string) =>
    output.split("\n").filter((line) => line.trimStart().startsWith(`${label}:`)).map((line) => line.split(/:\s+/).slice(1).join(": "));
  const describeAt = (command: string, mutations: StateMutation[], nowMs = NOW, scenario = easy) =>
    renderOpenShiftDiagnostic(command, scenario, { nowMs, mutations })!;
  // The same incident on OpenShift 4.22, whose oc is kubectl 1.35.
  const easy422 = { ...easy, clusterContext: { ...easy.clusterContext, version: "4.22.25" } };

  it.each([
    DESCRIBE,
    `oc describe machine/${M2} -n openshift-machine-api`,
    `oc -n openshift-machine-api describe machines.machine.openshift.io ${M2}`,
    "oc describe machines -n openshift-machine-api",
    "oc describe machines -A",
  ])("renders %s", (command) => {
    expect(matchDiagnosticCommand(command)?.kind).toBe("describe-machines");
  });

  it.each([
    `oc describe machine ${M2}`,
    `oc describe machine ${M2} -n openshift-etcd`,
    `${DESCRIBE} --show-events=false`,
    "oc describe machines -n openshift-machine-api -l machine.openshift.io/cluster-api-machine-role=master",
    `oc describe node ${M0}`,
    `oc describe machine/${M2} node/${M0} -n openshift-machine-api`,
    `oc describe machine ${M2} -A`,
  ])("leaves %s to the model", (command) => {
    expect(matchDiagnosticCommand(command)).toBeNull();
  });

  it("describes the Failed master as machine-api leaves it", () => {
    const output = out(DESCRIBE);
    // Its own output only: no table from another command before it.
    expect(output.split("\n")[0]).toBe(`Name:         ${M2}`);
    // Annotations print key: value, labels key=value.
    expect(output).toMatch(/^Annotations:\s+machine\.openshift\.io\/instance-state: Unknown$/m);
    expect(output).toMatch(/^Labels:\s+machine\.openshift\.io\/cluster-api-cluster=/m);
    expect(output).toMatch(/^ {4}Kind:\s+ControlPlaneMachineSet\n {4}Name:\s+cluster$/m);
    expect(output).toMatch(/^ {6}Name:\s+EtcdQuorumOperator\n {6}Owner:\s+clusteroperator\/etcd$/m);
    expect(output).toMatch(
      /Message:\s+Instance not found on provider\n\s+Reason:\s+InstanceMissing\n\s+Severity:\s+Warning\n\s+Status:\s+False\n\s+Type:\s+InstanceExists/,
    );
    expect(field(output, "Error Message")).toEqual(["can't find created instance"]);
    expect(field(output, "Phase")).toEqual(["Failed"]);
    expect(field(output, "Vm State")).toEqual(["Unknown"]);
    // nodelink never clears the nodeRef: it names the Node the cloud deleted.
    expect(output).toMatch(new RegExp(`^ {2}Node Ref:\\n {4}Kind:\\s+Node\\n {4}Name:\\s+${M2}$`, "m"));
    // Each condition type once.
    const types = field(output, "Type").filter((type) => !["Hostname", "InternalDNS", "InternalIP"].includes(type));
    expect(types).toEqual(["Drainable", "InstanceExists", "Terminable", "MachineCreated"]);
    // The Machine failed an hour before the alert fired (its `for: 60m`), as the scenario's events say.
    expect(output).toContain("Last Transition Time:  2026-12-18T09:00:00Z");
    expect(field(output, "Generation")).toEqual(["2"]);
    expect(output.split("\n").slice(-1)[0]).toMatch(/^Events:\s+<none>$/);
  });

  it("dates the original fleet from the incident, so a read the next UTC day agrees", () => {
    const created = (nowMs: number) => field(describeAt(`oc describe machine ${M0} -n openshift-machine-api`, [], nowMs).output, "Creation Timestamp")[0];
    const before = created(Date.parse("2026-12-18T23:59:00Z"));
    expect(created(Date.parse("2026-12-19T00:01:00Z"))).toBe(before);
    expect(created(NOW)).toBe(before);
    // Between 90 and 91 days old, as AGE 90d says.
    const age = NOW - Date.parse(before);
    expect(age).toBeGreaterThanOrEqual(90 * 86_400_000);
    expect(age).toBeLessThan(91 * 86_400_000);
  });

  it("agrees with -o wide on the VM state", () => {
    const failedRow = out("oc get machines -n openshift-machine-api -o wide").split("\n").find((line) => line.startsWith(M2))!;
    expect(failedRow).toMatch(/\sUnknown$/);
  });

  it("keeps the hook and InstanceMissing while the Failed master's member is listed, then shows the drain", () => {
    const mutations = [{ command: DELETE, at: NOW - 1_000, rendered: true }];
    const blocked = describeAt(DESCRIBE, mutations).output;
    expect(field(blocked, "Phase")).toEqual(["Deleting"]);
    expect(field(blocked, "Deletion Timestamp")).toEqual(["2026-12-18T11:59:59Z"]);
    expect(field(blocked, "Generation")).toEqual(["3"]);
    expect(blocked).toMatch(/^ {6}Name:\s+EtcdQuorumOperator$/m);
    expect(blocked).toContain("Reason:                InstanceMissing");
    expect(blocked).not.toContain("Type:                  Drained");
    expect(renderOpenShiftDiagnostic(`oc rsh -n openshift-etcd etcd-${M0} etcdctl member list -w table`, easy, { nowMs: NOW, mutations })!.output).toContain(M2);
    expect(blocked).toMatch(/^ {2}Normal\s+DrainBlocked\s+1s\s+machine-drain-controller\s+Drain blocked by pre-drain hook$/m);

    const drained = describeAt(DESCRIBE, mutations, NOW + 1_000).output;
    expect(drained).toMatch(/^ {2}Lifecycle Hooks:\n {2}Metadata:$/m);
    expect(drained).toMatch(/Message:\s+Drain finished successfully\n\s+Status:\s+True\n\s+Type:\s+Drained/);
    expect(drained).toContain("Reason:                InstanceMissing");
    expect(renderOpenShiftDiagnostic(`oc rsh -n openshift-etcd etcd-${M0} etcdctl member list -w table`, easy, { nowMs: NOW + 1_000, mutations })!.output).not.toContain(M2);
    // A Node deleted under the Machine has nothing to drain: no "drained" event.
    expect(drained.split("\nEvents:\n")[1].split("\n").slice(2).map((line) => line.trim().split(/\s+/)[1])).toEqual([
      "DrainBlocked",
      "DrainProceeds",
      "DrainSucceeded",
    ]);
    expect(describeAt(DESCRIBE, mutations, NOW + 5_000)).toEqual({
      output: `Error from server (NotFound): machines.machine.openshift.io "${M2}" not found`,
      exitCode: 1,
    });
  });

  it("dates a handed-over master's drain at the handover", () => {
    const mutations = [
      { command: DELETE, at: NOW - 60_000, rendered: true },
      { command: `oc delete machine ${M0} -n openshift-machine-api`, at: NOW - 13_500, rendered: true },
    ];
    const output = describeAt(`oc describe machine ${M0} -n openshift-machine-api`, mutations).output;
    expect(output).toMatch(/Last Transition Time:\s+2026-12-18T11:59:58Z\n\s+Message:\s+Drain finished successfully\n\s+Status:\s+True\n\s+Type:\s+Drained/);
    expect(output).toMatch(new RegExp(`^ {2}Normal\\s+Deleted\\s+1s\\s+machine-drain-controller\\s+Node "${M0}" drained$`, "m"));
  });

  it("shows a replacement's events alone, and no events for several Machines on kubectl 1.36", () => {
    const mutations = [{ command: DELETE, at: NOW - 20_000, rendered: true }];
    const all = describeAt("oc describe machines -n openshift-machine-api", mutations).output;
    const described = all.split("\n\n\n");
    // The scenario's eight Machines, the Failed master replaced.
    expect(described).toHaveLength(8);
    expect(described.map((block) => block.split("\n")[0])).not.toContain(`Name:         ${M2}`);
    expect(all).not.toContain("Events:");
    const name = described.map((block) => block.split("\n")[0].split(/\s+/)[1]).find((machine) => /-master-[a-z0-9]{5}-2$/.test(machine))!;
    expect(name).toMatch(new RegExp(`^${INFRA}-master-[a-z0-9]{5}-2$`));
    const replacement = describeAt(`oc describe machine ${name} -n openshift-machine-api`, mutations).output;
    expect(replacement).toMatch(/^ {2}Normal\s+Created\s+16s\s+azure-controller\s+Created machine "/m);
    expect(replacement).toMatch(/^ {2}Normal\s+Updated\s+11s\s+azure-controller\s+Updated machine ".+"\. State: Running$/m);
    expect(field(replacement, "Phase")).toEqual(["Running"]);
    // kubectl 1.35 still shows each object's events.
    expect(describeAt("oc describe machines -n openshift-machine-api", mutations, NOW, easy422).output.match(/^Events:/gm)).toHaveLength(8);
  });

  it("describes the names it finds, then reports the rest", () => {
    const rendered = out(`oc describe machine ${M0} nope -n openshift-machine-api`);
    expect(rendered.split("\n")[0]).toBe(`Name:         ${M0}`);
    expect(rendered).not.toContain("Events:");
    expect(rendered.split("\n").slice(-1)[0]).toBe('Error from server (NotFound): machines.machine.openshift.io "nope" not found');
    expect(render(`oc describe machine ${M0} nope -n openshift-machine-api`)!.exitCode).toBe(1);
  });

  it("matches a bare name as a prefix, as kubectl does", () => {
    const masters = render(`oc describe machine ${INFRA}-master -n openshift-machine-api`)!;
    expect(masters.exitCode).toBe(0);
    expect(masters.output.split("\n\n").map((block) => block.split("\n")[0])).toEqual([M0, M1, M2].map((name) => `Name:         ${name}`));
    expect(masters.output).not.toContain("Events:");
    // Only TYPE NAME matches a prefix, not TYPE/NAME.
    expect(render(`oc describe machine/${INFRA}-master -n openshift-machine-api`)!.exitCode).toBe(1);
    expect(render(`oc describe machine ${INFRA}-nothing -n openshift-machine-api`)).toEqual({
      output: `Error from server (NotFound): machines.machine.openshift.io "${INFRA}-nothing" not found`,
      exitCode: 1,
    });
  });

  it("gives no VM to a Machine scaled away while it was Provisioning", () => {
    const set = `${INFRA}-worker-eastus21`;
    const scale = (replicas: number, at: number) => ({ command: `oc scale machineset ${set} --replicas=${replicas} -n openshift-machine-api`, at, rendered: true });
    const mutations = [scale(3, NOW - 6_500), scale(2, NOW - 2_500)];
    const doomed = describeAt("oc get machines -n openshift-machine-api", mutations).output.split("\n").find((line) => line.includes("Deleting"))!.split(/\s+/)[0];
    const output = describeAt(`oc describe machine ${doomed} -n openshift-machine-api`, mutations).output;
    expect(output).toMatch(/Reason:\s+InstanceNotCreated/);
    expect(output).toMatch(/Message:\s+Node drain skipped\n\s+Status:\s+True\n\s+Type:\s+Drained/);
    expect(output).not.toContain("Provider ID:");
    expect(output.split("\nEvents:\n")[1].split("\n").slice(2).map((line) => line.trim().split(/\s+/)[1])).toEqual(["Created", "DrainSkipped"]);
    for (const time of output.match(/\d{4}-\d\d-\d\dT[\d:]+Z/g)!) expect(Date.parse(time)).toBeLessThanOrEqual(NOW);
  });

  it("drops a replacement's events after three hours", () => {
    const mutations = [{ command: DELETE, at: NOW - 3 * 3_600_000 - 60_000, rendered: true }];
    const name = describeAt("oc get machines -n openshift-machine-api", mutations).output.match(new RegExp(`${INFRA}-master-[a-z0-9]{5}-2`))![0];
    expect(describeAt(`oc describe machine ${name} -n openshift-machine-api`, mutations).output).toMatch(/^Events:\s+<none>$/m);
  });

  it("keeps the same past when the alert has no usable time", () => {
    const alerts = easy.clusterContext.alerts.map((alert) => ({ ...alert, firingTime: "soon" }));
    const scenario = {
      ...easy,
      clusterContext: { ...easy.clusterContext, alerts },
      incidentTicket: { ...easy.incidentTicket, reportedTime: "2026-12-18T09:30:00Z" },
    };
    expect(field(describeAt(DESCRIBE, [], NOW - 1_000, scenario).output, "Creation Timestamp")).toEqual(
      field(describeAt(DESCRIBE, [], NOW + 1_000, scenario).output, "Creation Timestamp"),
    );
  });

  it("names a worker's MachineSet as its owner", () => {
    const worker = out("oc get machines -n openshift-machine-api").split("\n").find((line) => line.includes("-worker-"))!.split(/\s+/)[0];
    const set = worker.replace(/-[a-z0-9]{5}$/, "");
    const output = out(`oc describe machine ${worker} -n openshift-machine-api`);
    expect(output).toContain(`machine.openshift.io/cluster-api-machineset=${set}`);
    expect(output).toMatch(new RegExp(`Kind:\\s+MachineSet\\n\\s+Name:\\s+${set}$`, "m"));
    expect(output).toMatch(/^ {2}Lifecycle Hooks:\n {2}Metadata:$/m);
    expect(field(output, "Name").filter((name) => name === worker)).toHaveLength(2); // the Machine and its Node
  });
});

describe("oc logs of the Machine API controllers", () => {
  const CPMS = "oc logs -n openshift-machine-api deployment/control-plane-machine-set-operator";
  const MACHINES = "oc logs -n openshift-machine-api deployment/machine-api-controllers -c machine-controller";
  const MACHINESETS = "oc logs -n openshift-machine-api deployment/machine-api-controllers -c machineset-controller";
  const DELETE = `oc delete machine ${M2} -n openshift-machine-api`;
  const KLOG = /^[IWE]1218 \d{2}:\d{2}:\d{2}\.\d{6} {7}1 [a-z_]+\.go:\d+\] /;
  const easy422 = { ...easy, clusterContext: { ...easy.clusterContext, version: "4.22.25" } };
  const logs = (command: string, mutations: StateMutation[] = [], nowMs = NOW, scenario = easy) =>
    renderOpenShiftDiagnostic(command, scenario, { nowMs, mutations });
  const lines = (command: string, mutations: StateMutation[] = [], nowMs = NOW) => logs(command, mutations, nowMs)!.output.split("\n");
  /** A klog line's time, in microseconds since the epoch. */
  const microsOf = (line: string) => {
    const [, month, day, hour, minute, second, micros] = line.match(/^[IWE](\d\d)(\d\d) (\d\d):(\d\d):(\d\d)\.(\d{6})/)!;
    return Date.UTC(2026, Number(month) - 1, Number(day), Number(hour), Number(minute), Number(second)) * 1000 + Number(micros);
  };
  const deleted = (atMs: number) => [{ command: DELETE, at: atMs, rendered: true }];

  it.each([
    [CPMS, "control-plane-machine-set-operator", undefined],
    [`oc logs deploy/machine-api-controllers -c machine-controller --tail=20 -n openshift-machine-api`, "machine-api-controllers", 20],
    [`oc -n openshift-machine-api logs deployments.apps/machine-api-controllers --tail 5`, "machine-api-controllers", 5],
  ])("matches %s", (command, deployment, tail) => {
    const matched = matchDiagnosticCommand(command);
    expect(matched).toMatchObject({ kind: "controller-logs", deployment });
    expect(matched?.tail).toBe(tail);
  });

  it.each([
    `${CPMS} -f`,
    `${CPMS} --since=10m`,
    "oc logs deployment/control-plane-machine-set-operator",
    `oc logs -n openshift-machine-api pod/control-plane-machine-set-operator-7d9f8b6c4d-x2x4z`,
    `${MACHINES} | grep ${M2}`,
    `oc logs -n openshift-machine-api deployment/machine-api-controllers -c nodelink-controller`,
    `oc logs -n openshift-machine-api deployment/machine-api-operator`,
  ])("leaves %s to the model", (command) => {
    expect(logs(command)).toBeNull();
  });

  it("shows the control plane machine set failing on the Failed master's deleted Node", () => {
    const output = lines(CPMS);
    for (const line of output) expect(line).toMatch(KLOG);
    expect(output.slice(-3)).toEqual([
      expect.stringMatching(/controller\.go:174\] "Reconciling control plane machine set" controller="controlplanemachineset" reconcileID="[0-9a-f-]{36}" namespace="openshift-machine-api" name="cluster"$/),
      expect.stringMatching(/controller\.go:175\] "Finished reconciling control plane machine set" /),
      expect.stringMatching(
        new RegExp(
          `^E1218 .* controller\\.go:494\\] "Reconciler error" err="error reconciling control plane machine set: error fetching machine info: ` +
            `could not generate machine info for machine ${M2}: error checking machine readiness: failed to get Node \\\\"${M2}\\\\": ` +
            `nodes \\\\"${M2}\\\\" not found" controller="controlplanemachineset" reconcileID="[0-9a-f-]{36}"$`,
        ),
      ),
    ]);
    // It never reads the Failed master's readiness, so it never waits for it.
    expect(output.some((line) => line.includes("Waiting for machine"))).toBe(false);
    // Backed-off retries since the Machine failed, none after now.
    const errors = output.filter((line) => line.includes('"Reconciler error"'));
    expect(errors).toHaveLength(11);
    for (const line of output) expect(microsOf(line)).toBeLessThanOrEqual(NOW * 1000);
    expect(lines(`${CPMS} --tail=3`)).toEqual(output.slice(-3));
  });

  it.each([
    ["quiet", [] as StateMutation[]],
    ["while the replacement provisions", deleted(NOW - 10_000)],
  ])("prints the same past on a later read (%s)", (_label, mutations) => {
    // Seven seconds later, and eleven minutes later, past the next resync.
    for (const laterMs of [7_000, 11 * 60_000]) {
      for (const command of [CPMS, MACHINES]) {
        const first = lines(command, mutations);
        const later = lines(command, mutations, NOW + laterMs).filter((line) => microsOf(line) <= NOW * 1000);
        // Only the oldest lines may have rotated away.
        expect(later.length, command).toBeGreaterThan(first.length / 2);
        expect(first.slice(-later.length), command).toEqual(later);
      }
    }
  });

  it("creates the replacement once the Failed master is gone, then waits for it", () => {
    const output = logs(CPMS, deleted(NOW - 20_000))!.output;
    const messages = output
      .split("\n")
      .filter((line) => line.startsWith("I"))
      .map((line) => line.match(/\] "([^"]+)"/)![1])
      .filter((message) => !message.includes("reconciling control plane machine set"));
    const created = output.split("\n").find((line) => line.includes('"Created machine"'))!;
    const replacement = created.match(/machineName="([^"]+)"/)![1];
    expect(replacement).toMatch(new RegExp(`^${INFRA}-master-[a-z0-9]{5}-2$`));
    // klog v2.140 keeps one namespace and moves name to its new value.
    expect(created).toMatch(
      new RegExp(
        `\\] "Created machine" controller="controlplanemachineset" reconcileID="[0-9a-f-]{36}" namespace="openshift-machine-api" ` +
          `updateStrategy="RollingUpdate" index=2 name="<Unknown>" machineName="${replacement}" failureDomain="AzureFailureDomain\\{Zone:3\\}"$`,
      ),
    );
    expect(output).toMatch(/updates\.go:533\] "Created replacement machine" .* index=2 name="<Unknown>"$/m);
    const createdAt = messages.indexOf("Created replacement machine");
    expect(messages.slice(createdAt - 2, createdAt + 1)).toEqual(["Observed Machine Configuration", "Created machine", "Created replacement machine"]);
    expect(output).toMatch(/replicas=2 readyReplicas=2 updatedReplicas=2 unavailableReplicas=1\n.*"Created machine"/);
    expect(messages.slice(createdAt + 1)).toContain("Waiting for machine to become ready");
    expect(output).toMatch(new RegExp(`"Waiting for machine to become ready" .*index=2 name="${replacement}"$`, "m"));
    // It asks again every 5 seconds, give or take the lines before this one.
    const waits = output.split("\n").filter((line) => line.includes("Waiting for machine to become ready")).map(microsOf);
    expect(waits.length).toBeGreaterThan(1);
    expect(Math.abs(waits[1] - waits[0] - 5_000_000)).toBeLessThan(5_000);
    // Once the Failed master is gone, no reconcile fails on its lost Node.
    const firstCreate = output.split("\n").findIndex((line) => line.includes('"Created machine"'));
    expect(output.split("\n").slice(firstCreate).some((line) => line.includes("Reconciler error"))).toBe(false);
    expect(output.split("\n").slice(-2)[0]).toMatch(/readyReplicas=3 updatedReplicas=3 unavailableReplicas=0$/);
    // Same request, same lines.
    expect(logs(CPMS, deleted(NOW - 20_000))!.output).toBe(output);
  });

  it("counts a healthy master that hands over as ready", () => {
    const mutations = [
      { command: DELETE, at: NOW - 60_000, rendered: true },
      { command: `oc delete machine ${M0} -n openshift-machine-api`, at: NOW - 13_500, rendered: true },
    ];
    const output = logs(CPMS, mutations, NOW - 5_000)!.output;
    expect(output).toMatch(new RegExp(`"Created replacement machine" .*index=0 name="${M0}"$`, "m"));
    expect(output).toMatch(new RegExp(`"Waiting for replacement machine to become ready" .*index=0 name="${M0}" replacementName="${INFRA}-master-[a-z0-9]{5}-0"$`, "m"));
    expect(output.split("\n").filter((line) => line.includes("Observed Machine Configuration")).slice(-1)[0]).toMatch(
      /replicas=4 readyReplicas=3 updatedReplicas=3 unavailableReplicas=0$/,
    );
  });

  it("shows machine-controller skipping the Failed master, then deleting it", () => {
    const quiet = logs(MACHINES)!.output;
    expect(quiet).toMatch(new RegExp(`^W1218 .* controller\\.go:335\\] ${M2}: machine has gone "Failed" phase\\. It won't reconcile$`, "m"));
    expect(quiet).toMatch(new RegExp(`\\] ${M0}: reconciling machine triggers idempotent update$`, "m"));

    const output = lines(MACHINES, deleted(NOW - 20_000));
    for (const line of output) expect(line).toMatch(KLOG);
    const order = [
      `${M2}: going into phase "Deleting"`,
      `${M2}: reconciling machine triggers delete`,
      `drain_controller.go:90] ${M2}: not draining machine: lifecycle blocked by pre-drain hook`,
      `drain_controller.go:133] Could not find node from noderef, it may have already been deleted: ${M2}`,
      `actuator.go:142] Deleting machine ${M2}`,
      `controller.go:316] ${M2}: deleting node "${M2}" for machine`,
      `controller.go:444] Node "${M2}" not found`,
      `${M2}: machine deletion successful`,
      'going into phase "Provisioning"',
      "created instance, requeuing",
      'going into phase "Provisioned"',
      'going into phase "Running"',
    ].map((message) => output.findIndex((line) => line.includes(message)));
    expect(order.every((index) => index >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    // Its VM is already gone: no wait for Azure to terminate it.
    expect(output.some((line) => line.includes("can't proceed deleting machine"))).toBe(false);
    const times = output.map(microsOf);
    expect(times).toEqual([...times].sort((a, b) => a - b));
    expect(lines(`${MACHINES} --tail=3`, deleted(NOW - 20_000))).toEqual(output.slice(-3));
    expect(logs(`${MACHINES} --tail=0`)).toEqual({ output: "", exitCode: 0 });
  });

  it("names the default container and fails the way oc does", () => {
    const defaulted = logs("oc logs -n openshift-machine-api deployment/machine-api-controllers")!;
    const containers =
      "machineset-controller, machine-controller, nodelink-controller, " +
      "machine-healthcheck-controller, kube-rbac-proxy-machineset-mtrc, kube-rbac-proxy-machine-mtrc, kube-rbac-proxy-mhc-mtrc";
    expect(defaulted.output.split("\n")[0]).toBe(`Defaulted container "machineset-controller" out of: ${containers}`);
    expect(logs("oc logs -n openshift-machine-api deployment/control-plane-machine-set-controller -c controller")).toEqual({
      output: 'error: error from server (NotFound): deployments.apps "control-plane-machine-set-controller" not found in namespace "openshift-machine-api"',
      exitCode: 1,
    });
    // Not a key every object inherits.
    expect(logs("oc logs -n openshift-machine-api deployment/constructor")!.output).toContain('deployments.apps "constructor" not found');
    const pod = /control-plane-machine-set-operator-[a-z0-9]{10}-[a-z0-9]{5}/.source;
    const bad = logs(`${CPMS} -c controller`)!;
    expect(bad.exitCode).toBe(1);
    expect(bad.output).toMatch(new RegExp(`^error: container controller is not valid for pod ${pod} out of: control-plane-machine-set-operator$`));
    // kubectl 1.35 does not list the containers.
    expect(logs(`${CPMS} -c controller`, [], NOW, easy422)!.output).toMatch(new RegExp(`^error: container controller is not valid for pod ${pod}$`));
    expect(logs(`${CPMS} --tail=-5`)).toEqual({ output: "error: --tail must be greater than or equal to -1", exitCode: 1 });
    expect(logs(`${CPMS} --tail=-1`)!.output).toBe(logs(CPMS)!.output);
  });

  it("logs the MachineSet controller scaling a set up", () => {
    const [set, desired] = out("oc get machinesets -n openshift-machine-api").split("\n")[1].split(/\s+/);
    expect(desired).toBe("2");
    const mutations = [{ command: `oc scale machineset ${set} --replicas=4 -n openshift-machine-api`, at: NOW - 10_000, rendered: true }];
    expect(lines(MACHINESETS, mutations)).toEqual([
      expect.stringMatching(new RegExp(`controller\\.go:361\\] Too few replicas for machine\\.openshift\\.io/v1beta1, Kind=MachineSet openshift-machine-api/${set}, need 4, creating 2$`)),
      expect.stringMatching(/controller\.go:367\] Creating machine 1 of 2, \( spec\.replicas\(4\) > currentMachineCount\(2\) \)$/),
      expect.stringMatching(/controller\.go:367\] Creating machine 2 of 2, \( spec\.replicas\(4\) > currentMachineCount\(2\) \)$/),
    ]);
  });

  it("replaces a deleted worker while it drains", () => {
    const worker = out("oc get machines -n openshift-machine-api").split("\n").find((line) => line.includes("-worker-"))!.split(/\s+/)[0];
    const mutations = [{ command: `oc delete machine ${worker} -n openshift-machine-api`, at: NOW - 1_000, rendered: true }];
    expect(lines(MACHINESETS, mutations)[1]).toMatch(/Creating machine 1 of 1, \( spec\.replicas\(2\) > currentMachineCount\(1\) \)$/);
    expect(logs("oc get machines -n openshift-machine-api", mutations)!.output).toMatch(/Provisioning/);
  });

  it("answers a month-old incident on a large fleet quickly", () => {
    const sets = out("oc get machinesets -n openshift-machine-api").split("\n").slice(1).map((line) => line.split(/\s+/)[0]);
    const mutations = sets.map((set) => ({ command: `oc scale machineset ${set} --replicas=99 -n openshift-machine-api`, at: NOW, rendered: true }));
    const started = performance.now();
    expect(lines(MACHINES, mutations, NOW + 30 * 86_400_000)).toHaveLength(500);
    // Milliseconds now; seconds when it builds every resync since the incident.
    expect(performance.now() - started).toBeLessThan(1500);
  });

  it("answers fifty scale changes quickly and keeps the log's newest lines", () => {
    const set = out("oc get machinesets -n openshift-machine-api").split("\n")[1].split(/\s+/)[0];
    const mutations = Array.from({ length: 50 }, (_, i) => ({
      command: `oc scale machineset ${set} --replicas=${i % 2 ? 0 : 99} -n openshift-machine-api`,
      at: NOW - (50 - i) * 45_000,
      rendered: true,
    }));
    // About 25-70 ms each on a laptop; CI runs this under coverage, which is
    // several times slower. The bound catches a replay per sample (seconds).
    for (const command of [CPMS, MACHINES, MACHINESETS]) {
      const started = performance.now();
      const rendered = logs(command, mutations)!;
      expect(performance.now() - started, command).toBeLessThan(1500);
      expect(rendered.output.split("\n").length, command).toBeLessThanOrEqual(500);
      expect(rendered.output.length, command).toBeLessThan(100_000);
    }
    // The newest line is the last change's.
    const last = lines(MACHINES, mutations).slice(-1)[0];
    expect(microsOf(last)).toBeGreaterThan((NOW - 45_000) * 1000);
  });
});
