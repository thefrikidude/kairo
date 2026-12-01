import React from "react";
import { X } from "lucide-react";
import type { TaskWorkspace } from "../../shared/api.js";
import { Button } from "./components/ui/button.js";
import type { ContextAction } from "./context-menu.js";
import { WorkspaceTitle } from "./workspace-title.js";

/**
 * A pane beside the active one. Clicking anywhere in it makes its chat the active one, which then
 * gets the full top bar.
 */
export function SecondaryPane({
  workspace,
  first,
  actions,
  onRename,
  onFocus,
  onClose,
  children,
}: {
  workspace?: TaskWorkspace;
  /** The top-left pane leaves room for the window controls when the sidebar is hidden. */
  first?: boolean;
  actions?: ContextAction[];
  onRename(title: string): void;
  onFocus(): void;
  onClose(): void;
  children: React.ReactNode;
}): React.JSX.Element {
  return (
    <section
      className="pane pane-secondary flex min-h-0 min-w-0 flex-1 flex-col"
      aria-label={`${workspace?.name ?? "Chat"} pane`}
      onPointerDownCapture={onFocus}
    >
      <header className={`topbar ${first ? "topbar-first" : ""}`}>
        <WorkspaceTitle
          name={workspace?.name ?? workspace?.branch ?? "Chat"}
          actions={actions}
          disabled={!workspace || !!workspace.archivedAt}
          onRename={onRename}
        />
        <Button
          variant="ghost"
          size="icon"
          className="ml-auto size-8 shrink-0 rounded-md text-muted-foreground"
          aria-label="Close pane"
          title="Close pane"
          onClick={onClose}
        >
          <X />
        </Button>
      </header>
      {children}
    </section>
  );
}
