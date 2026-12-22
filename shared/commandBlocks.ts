import type { CompatibleCommandType } from "./types/platform";

const COMMAND_BLOCK = /```(oc|kubectl|kql|geneva)\n([\s\S]*?)```/g;

/** The runnable command blocks of a chat reply, in order, trimmed, empty ones left out. */
export function extractCommandBlocks(
  content: string,
): { type: CompatibleCommandType; command: string }[] {
  return [...content.matchAll(COMMAND_BLOCK)]
    .map(([, type, command]) => ({ type: type as CompatibleCommandType, command: command.trim() }))
    .filter(({ command }) => command !== "");
}
