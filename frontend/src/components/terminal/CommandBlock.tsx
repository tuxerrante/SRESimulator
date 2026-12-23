"use client";

import { useEffect, useRef, useState } from "react";
import { Loader2 } from "lucide-react";
import type { TerminalEntry, TerminalWatch } from "@shared/types/terminal";
import { stripTerminalCommandEcho } from "@shared/stripTerminalCommandEcho";
import { useGameStore } from "@/stores/gameStore";
import { cn } from "@/lib/utils";

interface CommandBlockProps {
  entry: TerminalEntry;
}

const TYPE_COLORS: Record<string, string> = {
  oc: "text-emerald-400",
  kubectl: "text-cyan-400",
  kql: "text-blue-400",
  geneva: "text-purple-400",
};

const WATCH_TICK_MS = 500;

/** When the watch stops printing: stopped by the player or the next command, or at its end. */
function watchEnd(entry: TerminalEntry, watch: TerminalWatch): number {
  return watch.stoppedAt ?? entry.timestamp + watch.durationMs;
}

/** The clock a running watch reveals its rows by; it stops ticking once the watch ends. */
function useWatchClock(entry: TerminalEntry): number {
  const [now, setNow] = useState(() => Date.now());
  const end = entry.watch ? watchEnd(entry, entry.watch) : 0;
  useEffect(() => {
    if (!entry.watch || Date.now() >= end) return;
    const timer = setInterval(() => {
      const at = Date.now();
      setNow(at);
      if (at >= end) clearInterval(timer);
    }, WATCH_TICK_MS);
    return () => clearInterval(timer);
  }, [entry.watch, end]);
  return now;
}

export function CommandBlock({ entry }: CommandBlockProps) {
  const time = new Date(entry.timestamp).toLocaleTimeString();
  const stopWatch = useGameStore((s) => s.stopWatch);
  const now = useWatchClock(entry);
  const watch = entry.watch;
  const shownUntil = watch ? Math.min(now, watchEnd(entry, watch)) : 0;
  // A stopped watch ends at once, even when the stop landed between two ticks.
  const watching = watch !== undefined && watch.stoppedAt === undefined && now < watchEnd(entry, watch);
  const rows = watch
    ? watch.events.filter((event) => entry.timestamp + event.afterMs <= shownUntil).map((event) => event.line)
    : [];
  const displayOutput = [stripTerminalCommandEcho(entry.output, entry.command), ...rows].join("\n");
  // A running watch is the last entry (the next command ends it): keep its new rows in view.
  const end = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (watch) end.current?.scrollIntoView?.({ block: "end" });
  }, [watch, rows.length, watching]);

  return (
    <div className="font-mono text-sm mb-3">
      <div className="flex items-center gap-2 text-zinc-500 text-xs mb-0.5">
        <span>{time}</span>
        <span className={cn("uppercase font-bold text-[10px]", TYPE_COLORS[entry.type])}>
          [{entry.type}]
        </span>
        {entry.mode === "replay" && <span>(repeated; nothing changed since)</span>}
      </div>
      <div className="flex items-start">
        <span className="text-emerald-500 mr-2 select-none">$</span>
        <span className="text-zinc-200">{entry.command}</span>
      </div>
      <pre className="mt-1 text-zinc-400 whitespace-pre-wrap text-xs leading-relaxed pl-4">
        {displayOutput}
      </pre>
      {watching && (
        <div className="flex items-center gap-2 text-xs mt-0.5 pl-4 text-zinc-500">
          <Loader2 size={12} className="animate-spin text-emerald-400" aria-hidden="true" />
          <span>watching…</span>
          <button
            type="button"
            onClick={() => stopWatch(entry.id, Date.now())}
            className="rounded border border-zinc-700 px-1.5 text-zinc-300 hover:bg-zinc-800"
          >
            Stop
          </button>
        </div>
      )}
      {watch && !watching && <div className="text-xs mt-0.5 pl-4 text-zinc-500">^C</div>}
      <div ref={end} />
      {entry.exitCode !== 0 && (
        <div className="text-red-400 text-xs mt-0.5 pl-4">
          exit code: {entry.exitCode}
        </div>
      )}
    </div>
  );
}
