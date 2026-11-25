import * as React from "react";
import { ArrowUp, Square } from "lucide-react";
import { Button } from "./ui/button.js";
import { Textarea } from "./ui/textarea.js";
import { cn } from "../lib/utils.js";

/**
 * The message box shared by the start screens and chats: a unified rounded card with a full-width
 * auto-growing input above a compact toolbar holding context controls and the send/stop button.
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
        className="relative rounded-2xl border border-[var(--composer-outline)] bg-card shadow-[var(--composer-shadow)] transition-[border-color,box-shadow] duration-150 focus-within:border-[var(--input)]"
        onSubmit={(event) => {
          event.preventDefault();
          if (canSend) onSubmit();
        }}
      >
        {menu && items.length > 0 && (
          <div
            role="listbox"
            aria-label={menu.label}
            className="dropdown-glass absolute right-0 bottom-full left-0 z-10 mb-2 max-h-64 overflow-y-auto rounded-xl p-1"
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
        <div className="px-4 pt-3.5 pb-1.5">
          <Textarea
            aria-label={label}
            placeholder={placeholder}
            rows={1}
            autoFocus={autoFocus}
            className="field-sizing-content max-h-56 min-h-11 w-full text-[15px] leading-6 placeholder:text-muted-foreground/70"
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
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2 px-2.5 pt-1 pb-2.5">
          <div className="flex min-w-0 flex-wrap items-center gap-1">{leading}</div>
          <div className="ml-auto flex shrink-0 items-center gap-1">
            {trailing}
            {onStop ? (
              <Button
                type="button"
                size="icon"
                className="ml-1 size-8 rounded-full disabled:border-transparent disabled:bg-foreground/12 disabled:text-muted-foreground disabled:opacity-100 disabled:shadow-none"
                aria-label="Stop"
                onClick={onStop}
              >
                <Square className="size-3.5 fill-current" />
              </Button>
            ) : (
              <Button
                type="submit"
                size="icon"
                className="ml-1 size-8 rounded-full disabled:border-transparent disabled:bg-foreground/10 disabled:text-muted-foreground disabled:opacity-100 disabled:shadow-none"
                aria-label={sendLabel}
                disabled={!canSend}
              >
                <ArrowUp className="size-4" />
              </Button>
            )}
          </div>
        </div>
      </form>
    </div>
  );
}
