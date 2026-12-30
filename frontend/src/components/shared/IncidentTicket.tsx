"use client";

import type { IncidentTicket as IncidentTicketType } from "@shared/types/game";
import { useEffect, useReducer, useState } from "react";
import { cn, formatIncidentTime } from "@/lib/utils";
import { AlertTriangle, ChevronDown, ChevronRight } from "lucide-react";

interface IncidentTicketProps {
  ticket: IncidentTicketType;
  /** Shows the whole ticket whatever the player chose: the UI tour points at it. */
  forceOpen?: boolean;
}

const SEV_COLORS: Record<string, string> = {
  Sev1: "bg-red-600/20 text-red-400 ring-red-600/50",
  Sev2: "bg-orange-600/20 text-orange-400 ring-orange-600/50",
  Sev3: "bg-amber-600/20 text-amber-400 ring-amber-600/50",
  Sev4: "bg-blue-600/20 text-blue-400 ring-blue-600/50",
};

export function IncidentTicket({ ticket, forceOpen = false }: IncidentTicketProps) {
  const [expanded, setExpanded] = useState(true);
  const open = expanded || forceOpen;

  // The ticket stays on screen for the whole game, so its age has to move.
  const [, refreshAge] = useReducer((n: number) => n + 1, 0);
  useEffect(() => {
    const timer = setInterval(refreshAge, 60_000);
    return () => clearInterval(timer);
  }, []);

  return (
    <div data-tour="incident-ticket" className="flex max-h-[45%] flex-col border-b border-zinc-700 bg-zinc-800/50 overflow-hidden">
      <button
        type="button"
        onClick={() => setExpanded(!expanded)}
        aria-expanded={open}
        className={cn(
          "flex w-full shrink-0 items-center gap-2 px-3 py-2 bg-zinc-800 text-left hover:bg-zinc-700/60",
          // Inset: the root clips anything drawn outside the button.
          "focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-amber-400",
          open && "border-b border-zinc-700",
        )}
      >
        {open ? (
          <ChevronDown size={12} className="shrink-0 text-zinc-400" />
        ) : (
          <ChevronRight size={12} className="shrink-0 text-zinc-400" />
        )}
        <AlertTriangle size={14} className="shrink-0 text-amber-500" />
        <span className="shrink-0 text-xs font-semibold text-zinc-300">
          INCIDENT TICKET
        </span>
        <span
          className={cn(
            "text-xs px-1.5 py-0.5 rounded font-bold ring-1",
            SEV_COLORS[ticket.severity]
          )}
        >
          {ticket.severity}
        </span>
        {!open && (
          <span className="min-w-0 truncate text-xs text-zinc-400">{ticket.title}</span>
        )}
        <span className="shrink-0 text-xs text-zinc-500 ml-auto">{ticket.id}</span>
      </button>
      {open && (
        <div className="min-h-0 overflow-y-auto px-3 py-2 space-y-2 text-sm">
          <div>
            <span className="font-semibold text-zinc-200">{ticket.title}</span>
          </div>
          <div className="text-zinc-400 text-xs leading-relaxed">
            {ticket.description}
          </div>
          <div className="grid grid-cols-2 gap-x-4 gap-y-1 text-xs wrap-anywhere">
            <div>
              <span className="text-zinc-500">Customer Impact: </span>
              <span className="text-zinc-300">{ticket.customerImpact}</span>
            </div>
            <div>
              <span className="text-zinc-500">Reported: </span>
              <span className="text-zinc-300" title={ticket.reportedTime}>
                {formatIncidentTime(ticket.reportedTime)}
              </span>
            </div>
            <div>
              <span className="text-zinc-500">Cluster: </span>
              <span className="text-zinc-300 font-mono">{ticket.clusterName}</span>
            </div>
            <div>
              <span className="text-zinc-500">Region: </span>
              <span className="text-zinc-300">{ticket.region}</span>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
