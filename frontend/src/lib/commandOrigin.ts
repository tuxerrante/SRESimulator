import { extractCommandBlocks } from "@shared/commandBlocks";
import type { ChatMessage } from "@shared/types/chat";
import type { CompatibleCommandType } from "@shared/types/platform";
import { extractInlineCommands } from "./inlineCommands";

const SHELL_TOOL = /^(?:oc|kubectl|az|helm)$/;
/** One shell command in running text: up to the next one, a backtick or the line end. */
const SHELL_COMMAND = /\b(?:oc|kubectl|az|helm)\s(?:(?!\b(?:oc|kubectl|az|helm)\s)[^`\n])+/gi;
const FLAG_WITH_VALUE =
  /\s(?:-[nlco]|--(?:namespace|selector|container|output|context|cluster|kubeconfig|request-timeout))[= ]\S+/g;
/** The table a KQL query reads, after its `let` lines. */
const QUERY_TABLE = /(?:^|;)\s*([A-Z]\w+)/m;

/** The words before the options, so that `get pods`, `get pod/web-1` and `-n shop get pod` start alike. */
function operands(command: string): string[] {
  return command
    .replace(FLAG_WITH_VALUE, "")
    .split(/[\s\\]+/)
    .filter((word) => word && !word.startsWith("-"))
    .map((word) => word.toLowerCase().split("/")[0].replace(/[^a-z0-9]+$/, "").replace(/s$/, ""));
}

const escaped = (word: string): string => word.replace(/[^a-z0-9]/gi, "\\$&");
const saysWord = (message: string, word: string): boolean => new RegExp(`\\b${escaped(word)}\\b`, "i").test(message);

/** Whether the message asks for this in words: "show me the pods", "get pods", "check the logs". */
function asksInWords(message: string, [, verb = "", resource = ""]: string[]): boolean {
  const noun = verb === "log" ? verb : resource;
  if (!noun) return false;
  const verbs = `show|list|get|give|see|check|describe|display|inspect|${escaped(verb)}`;
  const fillers = "me|us|the|all|a|an|my|its|their|current|command|commands|for|to|of";
  return new RegExp(`\\b(?:${verbs})\\s+(?:(?:${fillers})\\s+)*${escaped(noun)}s?\\b`, "i").test(message);
}

/** Whether the player's message names this command: its tool, verb and resource, or a query's table. */
function names(message: string, command: string): boolean {
  // The one inside a loop or a heredoc counts, not the shell word before it.
  const [shell] = SHELL_TOOL.test(command.split(/\s/)[0]) ? [command] : (command.match(SHELL_COMMAND) ?? []);
  if (!shell) return saysWord(message, QUERY_TABLE.exec(command)?.[1] ?? command.split(/\s/)[0]);
  const wanted = operands(shell);
  // `az` nests its groups before the verb, up to the options.
  const head = wanted[0] === "az" ? operands(shell.split(/\s-/)[0]) : wanted.slice(0, 3);
  const named = (message.match(SHELL_COMMAND) ?? []).some((text) => {
    const asked = operands(text);
    return head.every((word, at) => asked[at] === word);
  });
  return named || (/^(?:oc|kubectl)$/.test(wanted[0]) && asksInWords(message.replace(SHELL_COMMAND, ""), wanted));
}

/** A line of output the player quoted (chatDraftStore): its words ask for nothing. A command on its own line does. */
const QUOTED_OUTPUT = /^(`+)(?!`|\s*(?:oc|kubectl|az|helm)\s)(?:(?!\1).)*\1\s*?$/gim;

/**
 * Whether running this command was the mentor's idea: the first reply that
 * proposed it answers a message that does not name it. Every command gets its
 * Run button from a reply, so the ones the player asked for are there too.
 */
export function isMentorsIdea(
  messages: readonly ChatMessage[],
  command: string,
  type: CompatibleCommandType,
): boolean {
  const wanted = command.trim();
  const proposedAt = messages.findIndex(
    ({ role, content }) =>
      role === "assistant" &&
      [...extractCommandBlocks(content), ...extractInlineCommands(content)].some(
        (proposed) => proposed.type === type && proposed.command === wanted,
      ),
  );
  if (proposedAt === -1) return false;
  const question = messages.slice(0, proposedAt).filter(({ role }) => role === "user").pop();
  return !names((question?.content ?? "").replace(QUOTED_OUTPUT, ""), wanted);
}
