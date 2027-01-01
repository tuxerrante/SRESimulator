"use client";

import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import type { ChatMessage as ChatMessageType } from "@shared/types/chat";
import {
  isCommandTypeCompatibleWithPlatform,
  isDocumentationUrlAllowedForPlatform,
  type CompatibleCommandType,
  type PlatformId,
} from "@shared/types/platform";
import { CodeBlock } from "@/components/shared/CodeBlock";
import { isCommandType } from "@shared/commandBlocks";
import { visibleReply } from "@/lib/chat-markers";
import { inlineCommandType } from "@/lib/inlineCommands";
import { InlineCommand } from "./InlineCommand";
import { cn } from "@/lib/utils";
import { User, Bot, ExternalLink } from "lucide-react";

interface ChatMessageProps {
  message: ChatMessageType;
  platform?: PlatformId;
  onRunCommand?: (command: string, type: CompatibleCommandType) => void;
}

export function ChatMessage({
  message,
  platform,
  onRunCommand,
}: ChatMessageProps) {
  const isUser = message.role === "user";

  const displayContent = visibleReply(message.content);

  return (
    <div
      className={cn(
        "flex gap-3 px-4 py-3",
        isUser ? "bg-zinc-800/50" : "bg-transparent"
      )}
    >
      <div
        className={cn(
          "flex-shrink-0 w-7 h-7 rounded-full flex items-center justify-center mt-0.5",
          isUser ? "bg-blue-600" : "bg-amber-600"
        )}
      >
        {isUser ? (
          <User size={14} className="text-white" />
        ) : (
          <Bot size={14} className="text-white" />
        )}
      </div>
      <div className="flex-1 min-w-0">
        <div className="text-xs text-zinc-500 mb-1">
          {isUser ? "You" : "Dungeon Master"}
        </div>
        <div
          className={cn(
            "prose prose-invert prose-sm max-w-none prose-p:my-1 prose-headings:my-2 prose-ul:my-1 prose-li:my-0",
            // The player's own line breaks, one Terminal line under the other.
            isUser && "[&_p]:whitespace-pre-line [&_p_br]:hidden",
          )}
        >
          <ReactMarkdown
            remarkPlugins={[remarkGfm]}
            components={{
              a({ href, children, className, ...props }) {
                if (
                  !isUser &&
                  platform &&
                  href &&
                  !isDocumentationUrlAllowedForPlatform(platform, href)
                ) {
                  return (
                    <span
                      className="text-zinc-400"
                      title={`Reference not available for ${platform}`}
                    >
                      {children}
                    </span>
                  );
                }
                return (
                  <a
                    {...props}
                    href={href}
                    target="_blank"
                    rel="noopener noreferrer"
                    className={cn(
                      "inline-flex items-center gap-1 text-blue-400 hover:text-blue-300 underline",
                      className
                    )}
                  >
                    {children}
                    <ExternalLink
                      size={12}
                      className="inline flex-shrink-0"
                      aria-hidden="true"
                      focusable="false"
                    />
                  </a>
                );
              },
              code({ className, children, ...props }) {
                const match = /language-(\w+)/.exec(className || "");
                const lang = match ? match[1] : "";
                const codeStr = String(children).replace(/\n$/, "");

                if (lang === "bash" || isCommandType(lang)) {
                  return (
                    <CodeBlock
                      code={codeStr}
                      language={lang}
                      platform={platform}
                      onRun={onRunCommand}
                    />
                  );
                }

                // Inline code, or a block in another language: only a block ends with a newline.
                const inlineType =
                  isUser || String(children).includes("\n") ? null : inlineCommandType(codeStr);
                return (
                  <>
                    <code
                      className="bg-zinc-800 px-1 py-0.5 rounded text-emerald-400 text-xs"
                      {...props}
                    >
                      {children}
                    </code>
                    {inlineType &&
                      onRunCommand &&
                      platform &&
                      isCommandTypeCompatibleWithPlatform(platform, inlineType) && (
                        <InlineCommand command={codeStr} type={inlineType} onRun={onRunCommand} />
                      )}
                  </>
                );
              },
              pre({ children }) {
                return <>{children}</>;
              },
            }}
          >
            {displayContent}
          </ReactMarkdown>
        </div>
      </div>
    </div>
  );
}
