"use client";

import { useState } from "react";
import { X } from "lucide-react";
import { useGameStore } from "@/stores/gameStore";

/** Tells the player why the scenario may be one they already played. */
export function FallbackScenarioNotice() {
  const isFallback = useGameStore((s) => s.isFallbackScenario);
  const [dismissed, setDismissed] = useState(false);

  if (!isFallback || dismissed) return null;

  return (
    <div
      role="status"
      className="flex items-start gap-2 border-b border-amber-700/50 bg-amber-950/40 px-3 py-2 text-xs text-amber-200"
    >
      <span className="flex-1">
        A new scenario could not be generated, so this one comes from the built-in catalog. You may
        have played it before.
      </span>
      <button
        type="button"
        onClick={() => setDismissed(true)}
        aria-label="Dismiss notice"
        className="shrink-0 text-amber-300 hover:text-amber-100"
      >
        <X size={14} />
      </button>
    </div>
  );
}
