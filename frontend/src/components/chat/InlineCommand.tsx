"use client";

import { Play } from "lucide-react";
import type { CompatibleCommandType } from "@shared/types/platform";
import { useGameStore } from "@/stores/gameStore";

interface InlineCommandProps {
  command: string;
  type: CompatibleCommandType;
  onRun: (command: string, type: CompatibleCommandType) => void;
}

/** The Run button next to a command the coach wrote inside a sentence. */
export function InlineCommand({ command, type, onRun }: InlineCommandProps) {
  const isExecuting = useGameStore((s) => s.isExecuting);
  return (
    <button
      type="button"
      onClick={() => onRun(command, type)}
      disabled={isExecuting}
      aria-label={`Run ${command}`}
      title="Run"
      className="ml-1 inline-flex items-center rounded bg-emerald-600/20 p-1 align-middle text-emerald-400 transition-colors hover:bg-emerald-600/30 disabled:cursor-not-allowed disabled:opacity-50"
    >
      <Play size={10} aria-hidden="true" />
    </button>
  );
}
