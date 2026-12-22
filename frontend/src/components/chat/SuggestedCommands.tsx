"use client";

import { useMemo, useState } from "react";
import { Check, ChevronDown, ChevronRight, Copy, Play } from "lucide-react";
import { useGameStore } from "@/stores/gameStore";
import { cn } from "@/lib/utils";
import { extractCommandBlocks } from "@shared/commandBlocks";
import {
  isCommandTypeCompatibleWithPlatform,
  type CompatibleCommandType,
} from "@shared/types/platform";

interface SuggestedCommandsProps {
  onRunCommand?: (command: string, type: CompatibleCommandType) => void;
}

/**
 * Every runnable command the Dungeon Master suggested, newest first and once
 * each, pinned above the chat so the player need not scroll back for it. Unlike
 * a block in the chat, a row runs again, to poll a state that is changing.
 */
export function SuggestedCommands({ onRunCommand }: SuggestedCommandsProps) {
  const [open, setOpen] = useState(true);
  const [copied, setCopied] = useState<string | null>(null);
  const messages = useGameStore((s) => s.messages);
  const terminalEntries = useGameStore((s) => s.terminalEntries);
  const isExecuting = useGameStore((s) => s.isExecuting);
  const platform = useGameStore((s) => s.scenario?.platform);

  const commands = useMemo(() => {
    const latest = new Map<string, { type: CompatibleCommandType; command: string }>();
    for (const message of messages) {
      if (message.role !== "assistant") continue;
      for (const block of extractCommandBlocks(message.content)) {
        if (!platform || !isCommandTypeCompatibleWithPlatform(platform, block.type)) continue;
        const key = `${block.type} ${block.command}`;
        latest.delete(key);
        latest.set(key, block);
      }
    }
    return [...latest.values()].reverse();
  }, [messages, platform]);

  if (commands.length === 0) return null;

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
    <div className="border-b border-zinc-700 bg-zinc-900">
      <button
        type="button"
        onClick={() => setOpen(!open)}
        aria-expanded={open}
        className="flex w-full items-center gap-1.5 px-4 py-1.5 text-xs font-medium text-zinc-400 hover:text-zinc-200"
      >
        {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
        Suggested commands ({commands.length})
      </button>
      {open && (
        <ul className="max-h-28 overflow-y-auto px-2 pb-2">
          {commands.map(({ type, command }) => {
            const count = runs(type, command);
            const key = `${type} ${command}`;
            return (
              <li
                key={key}
                className="flex items-center gap-2 rounded px-2 py-1 hover:bg-zinc-800"
              >
                <span className="text-[10px] font-bold uppercase text-zinc-500">{type}</span>
                <code
                  className="flex-1 truncate font-mono text-xs text-emerald-400"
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
      )}
    </div>
  );
}
