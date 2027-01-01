import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { SuggestedCommands } from "./SuggestedCommands";
import { useGameStore } from "@/stores/gameStore";
import type { Scenario } from "@shared/types/game";

const scenario = {
  id: "s",
  platform: "openshift",
  title: "Machine loss",
  difficulty: "easy",
  description: "",
  incidentTicket: {
    id: "i", severity: "Sev2", title: "t", description: "", customerImpact: "",
    reportedTime: "2026-12-22T10:00:00Z", clusterName: "c", region: "eastus",
  },
  clusterContext: {
    name: "c", version: "4.21.0", region: "eastus", nodeCount: 6, status: "degraded",
    recentEvents: [], alerts: [], upgradeHistory: [],
  },
} as Scenario;

const reply = (id: string, content: string) =>
  useGameStore.getState().addMessage({ id, role: "assistant", content, timestamp: 0 });

describe("SuggestedCommands", () => {
  beforeEach(() => {
    useGameStore.getState().startGame(scenario, "session-token");
  });

  afterEach(() => {
    cleanup();
    useGameStore.getState().resetGame();
  });

  it("renders nothing before the Dungeon Master suggests a command", () => {
    const { container } = render(<SuggestedCommands onRunCommand={vi.fn()} />);
    expect(container.innerHTML).toBe("");
  });

  it("lists each runnable suggestion once and runs it again", () => {
    reply("1", "Check:\n```oc\noc get machines -n openshift-machine-api\n```");
    reply("2", "Then:\n```oc\noc get nodes\n```\nNot here:\n```kubectl\nkubectl get nodes\n```");
    reply("3", "Again:\n```oc\noc get machines -n openshift-machine-api\n```");
    useGameStore.getState().addTerminalEntry({
      id: "e", command: "oc get nodes", output: "", timestamp: 0, exitCode: 0, type: "oc",
    });
    const onRun = vi.fn();

    render(<SuggestedCommands onRunCommand={onRun} />);

    expect(screen.getByRole("button", { name: "Suggested commands (2)" })).toBeTruthy();
    const rows = screen.getAllByRole("listitem");
    expect(rows).toHaveLength(2);
    expect(within(rows[1]).getByText("ran ×1")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Run oc get nodes" }));
    expect(onRun).toHaveBeenCalledWith("oc get nodes", "oc");
  });

  it("lists a command written inside a sentence", () => {
    reply("1", "What does `oc get route -n web` show?");
    render(<SuggestedCommands onRunCommand={vi.fn()} />);
    expect(screen.getByRole("button", { name: "Run oc get route -n web" })).toBeTruthy();
  });

  it("groups reads before actions, each in the order first suggested", () => {
    const delete2 = "oc delete machine m-2 -n openshift-machine-api";
    const kubelet = "oc debug node/m-0 -- chroot /host systemctl restart kubelet";
    reply("1", `\`\`\`oc\n${kubelet}\n\`\`\``);
    reply("2", "```oc\noc get machines -n openshift-machine-api\n```");
    reply("3", `\`\`\`oc\n${delete2}\n\`\`\``);
    reply("4", "```oc\noc describe machine m-3 -n openshift-machine-api\n```");
    reply("5", "```oc\noc get machines -n openshift-machine-api\n```");

    render(<SuggestedCommands onRunCommand={vi.fn()} />);

    const commandsIn = (name: string) =>
      within(screen.getByRole("region", { name }))
        .getAllByRole("listitem")
        .map((row) => row.querySelector("code")?.textContent);
    expect(commandsIn("Read")).toEqual([
      "oc get machines -n openshift-machine-api",
      "oc describe machine m-3 -n openshift-machine-api",
    ]);
    expect(commandsIn("Act")).toEqual([kubelet, delete2]);
  });

  it("collapses", () => {
    reply("1", "```oc\noc get co\n```");
    render(<SuggestedCommands onRunCommand={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Suggested commands (1)" }));
    expect(screen.queryAllByRole("listitem")).toHaveLength(0);
  });
});
