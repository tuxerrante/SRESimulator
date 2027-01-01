"use client";

import { MessageSquare, Wrench } from "lucide-react";
import { cn } from "@/lib/utils";
import { useChatDraftStore } from "@/stores/chatDraftStore";
import { Header } from "./Header";

export type PhonePanel = "chat" | "tools";

interface GameLayoutProps {
  chatPanel: React.ReactNode;
  rightPanel: React.ReactNode;
  /** The one panel shown below md; from md up both are. */
  phonePanel: PhonePanel;
  onPhonePanelChange: (panel: PhonePanel) => void;
  onTourRestart?: () => void;
}

const PHONE_PANELS = [
  { id: "chat" as const, label: "Chat", icon: MessageSquare },
  { id: "tools" as const, label: "Tools", icon: Wrench },
];

export function GameLayout({
  chatPanel,
  rightPanel,
  phonePanel,
  onPhonePanelChange,
  onTourRestart,
}: GameLayoutProps) {
  const unsent = useChatDraftStore((s) => s.draft.trim() !== "");

  // Below md both panels fill the same grid cell. The other one is invisible, not
  // removed, so it keeps its size and still scrolls to its newest content.
  // `relative` keeps screen-reader-only text inside: it would scroll the page.
  const panelClass = (panel: PhonePanel) =>
    cn(
      "relative overflow-hidden max-md:col-start-1 max-md:row-start-1",
      phonePanel !== panel && "max-md:invisible",
    );

  return (
    <div className="flex flex-col h-dvh bg-zinc-950 text-zinc-100">
      <Header onTourRestart={onTourRestart} />
      <div className="flex-1 grid grid-cols-1 md:grid-cols-[2fr_3fr] grid-rows-[1fr] min-h-0 overflow-hidden">
        <div className={panelClass("chat")}>{chatPanel}</div>
        <div className={panelClass("tools")}>{rightPanel}</div>
      </div>
      <nav
        aria-label="Game panels"
        className="grid grid-cols-2 border-t border-zinc-700 bg-zinc-900 md:hidden"
      >
        {PHONE_PANELS.map(({ id, label, icon: Icon }) => (
          <button
            key={id}
            type="button"
            onClick={() => onPhonePanelChange(id)}
            aria-pressed={phonePanel === id}
            className={cn(
              "flex items-center justify-center gap-2 border-t-2 py-3 text-sm font-medium transition-colors",
              phonePanel === id
                ? "border-amber-500 text-amber-400"
                : "border-transparent text-zinc-400",
            )}
          >
            <Icon size={16} />
            {label}
            {id === "chat" && phonePanel !== "chat" && unsent && (
              <span className="size-2 rounded-full bg-amber-500">
                <span className="sr-only">message not sent yet</span>
              </span>
            )}
          </button>
        ))}
      </nav>
    </div>
  );
}
