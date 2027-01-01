import type { CompatibleCommandType } from "@shared/types/platform";
import { visibleReply } from "./chat-markers";
import { isKnownRead } from "./commandCount";

// A fence may open on a quote or list-item line; one still streaming runs to the end.
const FENCED_BLOCK =
  /^[ >]*(?:(?:[-*+]|\d+[.)]) +)?(`{3,}|~{3,})[^`\n]*\n[\s\S]*?(?:^[ >]*\1[`~]*[ \t]*$|(?![\s\S]))/gm;
const INLINE_CODE = /(?<!`)(`+)(?!`)([^\n]*?[^`\n])\1(?!`)/g;
const CLI_COMMAND = /^(oc|kubectl) \S+ \S/;
/** `...`, `[name]`, `$POD`, `POD`, a second command, or a flag left without its value. */
const NOT_WHOLE = /\.\.\.|\u2026|\s\[|\$\w|\s[A-Z][A-Z_]+(?:\s|$)|[;&\n]|\s(?:-n|-l|-o|--namespace)$/;
/** Reads that `isKnownRead` leaves out, because their answer may change from one run to the next. */
const STATUS_READ = /^\S+ (?:(?:rollout (?:status|history)|auth can-i) [^|<>`$]*|auth whoami)$/;
const DESCRIBE_WITHOUT_NAME = /^\S+ describe [^\s/]+$/;

/**
 * The CLI type of inline code that is a whole command the player can run, or
 * null. Only reads count: the coach also names a command that changes the
 * cluster to warn against it.
 */
export function inlineCommandType(code: string): CompatibleCommandType | null {
  const type = CLI_COMMAND.exec(code)?.[1] as "oc" | "kubectl" | undefined;
  if (!type || NOT_WHOLE.test(code) || DESCRIBE_WITHOUT_NAME.test(code)) return null;
  return isKnownRead(code, type) || STATUS_READ.test(code) ? type : null;
}

/** The runnable commands a chat reply names in inline code, in order. */
export function extractInlineCommands(
  content: string,
): { type: CompatibleCommandType; command: string }[] {
  const text = visibleReply(content).replace(FENCED_BLOCK, "");
  return [...text.matchAll(INLINE_CODE)].flatMap(([, , code]) => {
    // A pipe inside a table cell is written escaped.
    const command = code.trim().replaceAll("\\|", "|");
    const type = inlineCommandType(command);
    return type ? [{ type, command }] : [];
  });
}
