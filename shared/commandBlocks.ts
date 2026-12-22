import type { CompatibleCommandType } from "./types/platform";

/** The fenced-block languages the chat renders with a Run button. */
export const COMMAND_TYPES: readonly CompatibleCommandType[] = ["oc", "kubectl", "kql", "geneva"];

export function isCommandType(value: string): value is CompatibleCommandType {
  return (COMMAND_TYPES as readonly string[]).includes(value);
}

const QUOTE_MARKER = /^ {0,3}> ?/;
const FENCE_OPEN = /^( *)(`{3,}|~{3,})(.*)$/;

/** Strips `depth` blockquote markers, or returns null when the line has fewer. */
function unquote(line: string, depth: number): string | null {
  for (let i = 0; i < depth; i++) {
    const marker = QUOTE_MARKER.exec(line);
    if (!marker) return null;
    line = line.slice(marker[0].length);
  }
  return line;
}

/**
 * The runnable command blocks of a chat reply, in order, trimmed, empty ones
 * left out. Follows CommonMark fences as react-markdown renders them: backtick
 * or tilde fences, an info string after the language, CRLF, blockquoted fences
 * and indented fences in list items. An unclosed fence (a reply still
 * streaming) yields nothing.
 */
export function extractCommandBlocks(
  content: string,
): { type: CompatibleCommandType; command: string }[] {
  const lines = content.split(/\r?\n/);
  const blocks: { type: CompatibleCommandType; command: string }[] = [];

  for (let i = 0; i < lines.length; i++) {
    let depth = 0;
    let line = lines[i];
    while (QUOTE_MARKER.test(line)) {
      line = line.replace(QUOTE_MARKER, "");
      depth++;
    }
    const open = FENCE_OPEN.exec(line);
    if (!open) continue;
    const [, indent, fence, info] = open;
    if (fence[0] === "`" && info.includes("`")) continue;

    const language = info.trim().split(/\s+/)[0];
    const close = new RegExp(`^ *${fence[0]}{${fence.length},}[ \\t]*$`);
    const dedent = new RegExp(`^ {0,${indent.length}}`);
    const body: string[] = [];
    let closed = false;
    let j = i + 1;
    for (; j < lines.length; j++) {
      const inner = unquote(lines[j], depth);
      if (inner === null) {
        // The blockquote ended, and the fence with it.
        closed = true;
        j--;
        break;
      }
      if (close.test(inner)) {
        closed = true;
        break;
      }
      body.push(inner.replace(dedent, ""));
    }
    i = j;

    if (!closed || !isCommandType(language)) continue;
    const command = body.join("\n").trim();
    if (command !== "") blocks.push({ type: language, command });
  }
  return blocks;
}
