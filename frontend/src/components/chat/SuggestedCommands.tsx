"use client";

import { useMemo, useState } from "react";
import { Check, ChevronDown, ChevronRight, Copy, Play } from "lucide-react";
import { useGameStore } from "@/stores/gameStore";
import { cn } from "@/lib/utils";
import { extractInlineCommands } from "@/lib/inlineCommands";
import { actsOnCluster } from "@shared/clusterActions";
import { extractCommandBlocks } from "@shared/commandBlocks";
import {
  isCommandTypeCompatibleWithPlatform,
  type CompatibleCommandType,
} from "@shared/types/platform";

interface SuggestedCommandsProps {
  onRunCommand?: (command: string, type: CompatibleCommandType) => void;
}

type Suggestion = { type: CompatibleCommandType; command: string };

/**
 * Every runnable command the Dungeon Master suggested, once each, pinned above
 * the chat so the player need not scroll back for it: reads first, then the
 * commands that act on the cluster (`actsOnCluster`), each group in the order
 * first suggested.
 * Unlike a block in the chat, a row runs again, to poll a state that is changing.
 */
export function SuggestedCommands({ onRunCommand }: SuggestedCommandsProps) {
  const [open, setOpen] = useState(true);
  const [copied, setCopied] = useState<string | null>(null);
  const messages = useGameStore((s) => s.messages);
  const terminalEntries = useGameStore((s) => s.terminalEntries);
  const isExecuting = useGameStore((s) => s.isExecuting);
  const platform = useGameStore((s) => s.scenario?.platform);

  const groups = useMemo(() => {
    const suggested = new Map<string, Suggestion>();
    for (const message of messages) {
      if (message.role !== "assistant") continue;
      for (const block of [
        ...extractCommandBlocks(message.content),
        ...extractInlineCommands(message.content),
      ]) {
        if (!platform || !isCommandTypeCompatibleWithPlatform(platform, block.type)) continue;
        const key = `${block.type} ${block.command}`;
        if (!suggested.has(key)) suggested.set(key, block);
      }
    }
    const all = [...suggested.values()];
    return [
      { label: "Read", commands: all.filter((s) => !actsOnCluster(s.command)) },
      { label: "Act", commands: all.filter((s) => actsOnCluster(s.command)) },
    ].filter((group) => group.commands.length > 0);
  }, [messages, platform]);
  const total = groups.reduce((sum, group) => sum + group.commands.length, 0);

  if (total === 0) return null;

  const copy = async (key: string, command: string) => {
    try {
      await navigator.clipboard.writeText(command);
      setCopied(key);
      setTimeout(() => setCopied((current) => (current === key ? null : current)), 2000);
    } catch {
      // No clipboard (insecure context) or permission denied: nothing to confirm.
    }
  };

  const runs = (type: CompatibleCommandType, command: string) =>
    terminalEntries.filter((entry) => entry.type === type && entry.command.trim() === command).length;

  return (
    <div className="relative z-10 border-b-2 border-zinc-700 bg-zinc-950 shadow-lg shadow-black/40">
      <button
        type="button"
        onClick={() => setOpen(!open)}
        aria-expanded={open}
        className="flex w-full items-center gap-1.5 bg-zinc-900 px-4 py-1.5 text-xs font-medium text-zinc-300 hover:text-zinc-100"
      >
        {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
        Suggested commands ({total})
      </button>
      {open && (
        <div className="max-h-32 overflow-y-auto px-2 pb-2 phone:max-h-[min(8rem,20dvh)]">
          {groups.map((group) => (
            <section key={group.label} aria-labelledby={`suggested-${group.label}`}>
              <h3
                id={`suggested-${group.label}`}
                className="px-2 pt-1.5 text-[10px] font-semibold uppercase tracking-wide text-zinc-500"
              >
                {group.label}
              </h3>
              <ul>
                {group.commands.map(({ type, command }) => {
                  const count = runs(type, command);
                  const key = `${type} ${command}`;
                  return (
                    <li
                      key={key}
                      className="flex items-center gap-2 rounded px-2 py-1 hover:bg-zinc-800 phone:flex-wrap"
                    >
                      <span className="text-[10px] font-bold uppercase text-zinc-500 phone:mr-auto">{type}</span>
                      <code
                        className="flex-1 truncate font-mono text-xs text-emerald-400 phone:order-last phone:basis-full phone:whitespace-pre-wrap phone:break-words"
                        title={command}
                      >
                        {command}
                      </code>
                      {count > 0 && (
                        <span className="text-[10px] text-zinc-500">ran ×{count}</span>
                      )}
                      <button
                        type="button"
                        onClick={() => void copy(key, command)}
                        className="rounded p-1 text-zinc-500 hover:bg-zinc-700 hover:text-zinc-200"
                        title={copied === key ? "Copied" : "Copy"}
                        aria-label={`Copy ${command}`}
                      >
                        {copied === key ? <Check size={12} /> : <Copy size={12} />}
                      </button>
                      {onRunCommand && (
                        <button
                          type="button"
                          onClick={() => onRunCommand(command, type)}
                          disabled={isExecuting}
                          className={cn(
                            "flex items-center gap-1 rounded px-2 py-0.5 text-xs font-medium",
                            isExecuting
                              ? "cursor-not-allowed bg-zinc-700/30 text-zinc-500"
                              : "bg-emerald-600/20 text-emerald-400 hover:bg-emerald-600/30",
                          )}
                          title={count > 0 ? "Run again" : "Run command"}
                          aria-label={`Run ${command}`}
                        >
                          <Play size={12} />
                          Run
                        </button>
                      )}
                    </li>
                  );
                })}
              </ul>
            </section>
          ))}
        </div>
      )}
    </div>
  );
}
