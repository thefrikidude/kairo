import type React from "react";
import { useCallback, useRef, useState } from "react";

const optionSelector = '[role="option"]:not([disabled]):not([aria-disabled="true"])';

/**
 * Keyboard behaviour for a listbox whose focus stays on one element (a search field or the
 * listbox itself) and points at the active option through `aria-activedescendant`. Options need
 * an `id`; activating one clicks it, so mouse and keyboard share a single code path.
 */
export function useListbox(): {
  listRef: React.RefObject<HTMLDivElement | null>;
  activeId: string | undefined;
  setActiveId(id: string | undefined): void;
  onKeyDown(event: React.KeyboardEvent<HTMLElement>): void;
} {
  const listRef = useRef<HTMLDivElement>(null);
  const [activeId, setActiveId] = useState<string>();

  const onKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLElement>) => {
      const options = [...(listRef.current?.querySelectorAll<HTMLElement>(optionSelector) ?? [])];
      if (!options.length) return;
      const input = event.currentTarget instanceof HTMLInputElement ? event.currentTarget : null;
      let index = options.findIndex((option) => option.id === activeId);
      if (index < 0) index = options.findIndex((option) => option.ariaSelected === "true");
      let next: HTMLElement | undefined;
      switch (event.key) {
        case "ArrowDown":
          next = options[Math.min(index + 1, options.length - 1)];
          break;
        case "ArrowUp":
          next = options[index < 0 ? options.length - 1 : Math.max(index - 1, 0)];
          break;
        case "Home":
          // In a search field Home and End move the caret once there is text to move through.
          if (input?.value) return;
          next = options[0];
          break;
        case "End":
          if (input?.value) return;
          next = options.at(-1);
          break;
        case " ":
          if (input) return;
        // falls through
        case "Enter": {
          const current = options.find((option) => option.id === activeId);
          if (!current) return;
          event.preventDefault();
          current.click();
          return;
        }
        default:
          return;
      }
      event.preventDefault();
      if (!next) return;
      setActiveId(next.id);
      next.scrollIntoView({ block: "nearest" });
    },
    [activeId],
  );

  return { listRef, activeId, setActiveId, onKeyDown };
}
