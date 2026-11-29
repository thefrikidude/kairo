import React from "react";
import { cn } from "./lib/utils.js";

/** Compact 14px mark identifying an agent that has run inside a chat or workspace. */
export function AgentIcon({
  agentId,
  name,
  active = true,
  className,
}: {
  agentId: string;
  name?: string;
  /** The most recently active agent renders at full tone; earlier ones sit slightly muted. */
  active?: boolean;
  className?: string;
}): React.JSX.Element {
  const id = agentId.toLowerCase();
  const label = name ?? agentId;
  const muted = !active && "opacity-45";

  if (id === "claude" || id === "claude-agent-teams" || id === "openclaude") {
    return (
      <span
        title={label}
        aria-label={label}
        className={cn("inline-flex shrink-0", muted, className)}
      >
        <svg viewBox="0 0 16 16" className="size-3.5 text-[#d97757]" fill="none" aria-hidden="true">
          <path
            d="M8 1.5v13M1.5 8h13M3.4 3.4l9.2 9.2M12.6 3.4l-9.2 9.2"
            stroke="currentColor"
            strokeWidth="1.65"
            strokeLinecap="round"
          />
        </svg>
      </span>
    );
  }

  if (id === "codex") {
    return (
      <span
        title={label}
        aria-label={label}
        className={cn("inline-flex shrink-0", muted, className)}
      >
        <svg
          viewBox="0 0 16 16"
          className="size-3.5 text-foreground/90"
          fill="none"
          aria-hidden="true"
        >
          <path
            d="M8 2.2a2.7 2.7 0 0 1 2.4 1.5l1.9 1.1a2.7 2.7 0 0 1 1 3.7 2.7 2.7 0 0 1-1 3.7l-1.9 1.1A2.7 2.7 0 0 1 8 13.8a2.7 2.7 0 0 1-2.4-1.5l-1.9-1.1a2.7 2.7 0 0 1-1-3.7 2.7 2.7 0 0 1 1-3.7l1.9-1.1A2.7 2.7 0 0 1 8 2.2Z"
            stroke="currentColor"
            strokeWidth="1.35"
            strokeLinejoin="round"
          />
          <circle cx="8" cy="8" r="2.1" stroke="currentColor" strokeWidth="1.3" />
        </svg>
      </span>
    );
  }

  if (id === "antigravity") {
    return (
      <span
        title={label}
        aria-label={label}
        className={cn("inline-flex shrink-0", muted, className)}
      >
        <svg viewBox="0 0 16 16" className="size-3.5 text-[#5b8af5]" fill="none" aria-hidden="true">
          <path
            d="M3.2 13 8 2.6 12.8 13M5.3 9.7c1.6-1 3.8-1 5.4 0"
            stroke="currentColor"
            strokeWidth="1.75"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      </span>
    );
  }

  if (id === "gemini") {
    return (
      <span
        title={label}
        aria-label={label}
        className={cn("inline-flex shrink-0", muted, className)}
      >
        <svg
          viewBox="0 0 16 16"
          className="size-3.5 text-[#6ea8fe]"
          fill="currentColor"
          aria-hidden="true"
        >
          <path d="M8 1.4C8.4 5.1 10.9 7.6 14.6 8c-3.7.4-6.2 2.9-6.6 6.6-.4-3.7-2.9-6.2-6.6-6.6 3.7-.4 6.2-2.9 6.6-6.6Z" />
        </svg>
      </span>
    );
  }

  if (id === "opencode" || id === "opencode2") {
    return (
      <span
        title={label}
        aria-label={label}
        className={cn("inline-flex shrink-0", muted, className)}
      >
        <svg
          viewBox="0 0 16 16"
          className="size-3.5 text-foreground/85"
          fill="none"
          aria-hidden="true"
        >
          <rect
            x="2.6"
            y="2.2"
            width="10.8"
            height="11.6"
            rx="1.8"
            stroke="currentColor"
            strokeWidth="1.5"
          />
          <rect
            x="5.4"
            y="5.2"
            width="5.2"
            height="5.6"
            rx="0.6"
            fill="currentColor"
            opacity="0.55"
          />
        </svg>
      </span>
    );
  }

  if (id === "cursor") {
    return (
      <span
        title={label}
        aria-label={label}
        className={cn("inline-flex shrink-0", muted, className)}
      >
        <svg
          viewBox="0 0 16 16"
          className="size-3.5 text-foreground/90"
          fill="none"
          aria-hidden="true"
        >
          <path
            d="M8 1.6 13.6 4.8v6.4L8 14.4 2.4 11.2V4.8L8 1.6Z"
            stroke="currentColor"
            strokeWidth="1.4"
            strokeLinejoin="round"
          />
          <path d="M8 1.6v12.8M13.6 4.8 8 8 2.4 4.8" stroke="currentColor" strokeWidth="1.2" />
        </svg>
      </span>
    );
  }

  const initial = (label.trim()[0] ?? "?").toUpperCase();
  return (
    <span
      title={label}
      aria-label={label}
      className={cn(
        "inline-flex size-3.5 shrink-0 items-center justify-center rounded-[4px] bg-foreground/12 text-[9px] font-semibold text-foreground/85",
        muted,
        className,
      )}
    >
      {initial}
    </span>
  );
}
