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
    expect(after).toMatch(new RegExp(`${INFRA}-worker-eastus21-\\w{5}\\s+Ready\\s+worker\\s+5s`));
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
      `Machine deletions the player ran (a machine missing from the tables above is gone; describe returns NotFound):\nmachine ${M2} deleted at 2026-12-18T11:59:56Z`,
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
    const replacementRows = pods.split("\n").filter((row) => row.includes(`${INFRA}-`) && !row.includes("master-"));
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
