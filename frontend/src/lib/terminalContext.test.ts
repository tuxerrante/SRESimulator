import { describe, expect, it } from "vitest";
import type { TerminalEntry } from "@shared/types/terminal";
import { MAX_HISTORY_ENTRIES } from "@shared/terminalHistory";
import { buildTerminalContext } from "./terminalContext";

const entry = (command: string, extra: Partial<TerminalEntry> = {}): TerminalEntry => ({
  id: command, command, output: "", timestamp: 0, exitCode: 0, type: "oc", ...extra,
});
const reads = (count: number) => Array.from({ length: count }, (_, i) => entry(`oc get pod p${i}`));
const sent = (...entries: TerminalEntry[]) => buildTerminalContext(entries, []).commandHistory.map(({ command }) => command);
const FIX = "oc patch networkpolicy deny-all -n shop -p '{}'";

describe("buildTerminalContext", () => {
  it("keeps the fix, in its place, after more commands than it sends", () => {
    const commands = sent(entry("oc get nodes"), entry(FIX), ...reads(30));
    expect(commands).toHaveLength(MAX_HISTORY_ENTRIES);
    expect(commands[0]).toBe(FIX);
    expect(commands.slice(1)).toEqual(reads(30).slice(7).map(({ command }) => command));
  });

  it("sends the last entries only when no old change worked", () => {
    const last = reads(MAX_HISTORY_ENTRIES);
    const old = [entry(FIX, { mode: "refused" }), entry(FIX, { exitCode: 1 }), entry(FIX, { output: "Error from server (NotFound): x" }), entry("oc get nodes")];
    expect(sent(...old, ...last)).toEqual(last.map(({ command }) => command));
  });

  it("keeps room for the last commands after many changes", () => {
    const changes = Array.from({ length: 40 }, (_, i) => entry(`oc delete pod p${i}`));
    expect(sent(...changes)).toEqual(changes.slice(-MAX_HISTORY_ENTRIES).map(({ command }) => command));
    expect(sent(...changes, ...reads(30)).slice(5, 7)).toEqual(["oc delete pod p39", "oc get pod p12"]);
  });
});
