import * as React from "react";
import { ArrowUp, Square } from "lucide-react";
import { Button } from "./ui/button.js";
import { Textarea } from "./ui/textarea.js";
import { cn } from "../lib/utils.js";

/**
 * The message box shared by the start screens and chats: a soft rounded card that grows with the
 * text and holds only the send button, with the controls (location, agent, model) in a row
 * beneath it, outside the card.
 */
export function Composer({
  value,
  onChange,
  onSubmit,
  placeholder,
  label,
  sendLabel = "Send",
  canSend,
  onStop,
  menu,
  autoFocus,
  leading,
  trailing,
  className,
}: {
  value: string;
  onChange(value: string): void;
  onSubmit(): void;
  placeholder: string;
  label: string;
  sendLabel?: string;
  canSend: boolean;
  /** While set, the send button becomes a stop button, for an agent that is replying. */
  onStop?(): void;
  /** A list shown above the box (for example slash commands), picked with the keyboard or mouse. */
  menu?: {
    label: string;
    items: { id: string; label: string; detail?: string }[];
    onPick(id: string): void;
    onDismiss(): void;
  };
  autoFocus?: boolean;
  leading?: React.ReactNode;
  trailing?: React.ReactNode;
  className?: string;
}): React.JSX.Element {
  const [index, setIndex] = React.useState(0);
  const items = menu?.items ?? [];
  const first = items[0]?.id;
  // A new list starts at its first entry.
  React.useEffect(() => {
    setIndex(0);
  }, [first, items.length]);
  const active = React.useRef<HTMLButtonElement>(null);
  React.useEffect(() => {
    // Not returned: newer Chromium's scrollIntoView returns a promise, and an effect's return value
    // is treated as its cleanup function, which made React throw and blank the whole window.
    active.current?.scrollIntoView?.({ block: "nearest" });
  }, [index]);
  return (
    <div className={className}>
      <form
        className="relative rounded-2xl border border-[var(--composer-outline)] bg-card shadow-[var(--composer-shadow)] transition-colors"
        onSubmit={(event) => {
          event.preventDefault();
          if (canSend) onSubmit();
        }}
      >
        {menu && items.length > 0 && (
          <div
            role="listbox"
            aria-label={menu.label}
            className="absolute right-0 bottom-full left-0 z-10 mb-2 max-h-64 overflow-y-auto dropdown-glass rounded-lg p-1"
          >
            {items.map((item, position) => (
              <button
                key={item.id}
                type="button"
                role="option"
                aria-selected={position === index}
                ref={position === index ? active : undefined}
                className={cn(
                  "flex w-full items-baseline gap-3 rounded-lg px-3 py-1.5 text-left text-sm",
                  position === index && "bg-accent",
                )}
                // Keep focus in the box so typing continues.
                onMouseDown={(event) => event.preventDefault()}
                onMouseEnter={() => setIndex(position)}
                onClick={() => menu.onPick(item.id)}
              >
                <span className="shrink-0 font-medium">{item.label}</span>
                {item.detail && (
                  <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
                    {item.detail}
                  </span>
                )}
              </button>
            ))}
          </div>
        )}
        <div className="flex items-end gap-2 py-2 pr-3 pl-1">
          <Textarea
            aria-label={label}
            placeholder={placeholder}
            rows={1}
            autoFocus={autoFocus}
            className="field-sizing-content max-h-56 min-h-10 flex-1 px-4 py-2 text-[15px] leading-6"
            value={value}
            onChange={(event) => onChange(event.target.value)}
            onKeyDown={(event) => {
              if (menu && items.length && !event.nativeEvent.isComposing) {
                if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                  event.preventDefault();
                  const step = event.key === "ArrowDown" ? 1 : -1;
                  setIndex((current) => (current + step + items.length) % items.length);
                  return;
                }
                if (event.key === "Enter" || event.key === "Tab") {
                  event.preventDefault();
                  menu.onPick(items[Math.min(index, items.length - 1)]!.id);
                  return;
                }
                if (event.key === "Escape") {
                  event.preventDefault();
                  menu.onDismiss();
                  return;
                }
              }
              if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                if (canSend) onSubmit();
              }
            }}
          />
          {/* A slot as tall as one line of text, so the button lines up with it. */}
          <div className="flex h-10 shrink-0 items-center">
            {onStop ? (
              <Button
                type="button"
                size="icon"
                className="size-8 rounded-full disabled:border-transparent disabled:bg-foreground/12 disabled:text-muted-foreground disabled:opacity-100 disabled:shadow-none"
                aria-label="Stop"
                onClick={onStop}
              >
                <Square className="fill-current" />
              </Button>
            ) : (
              <Button
                type="submit"
                size="icon"
                className="size-8 rounded-full disabled:border-transparent disabled:bg-foreground/12 disabled:text-muted-foreground disabled:opacity-100 disabled:shadow-none"
                aria-label={sendLabel}
                disabled={!canSend}
              >
                <ArrowUp />
              </Button>
            )}
          </div>
        </div>
      </form>
      {(leading || trailing) && (
        <div className="mt-2 flex flex-wrap items-center justify-between gap-x-3 gap-y-1 px-2">
          <div className="flex min-w-0 items-center gap-1">{leading}</div>
          <div className="flex items-center gap-1">{trailing}</div>
        </div>
      )}
    </div>
  );
}
