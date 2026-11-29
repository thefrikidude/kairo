import React from "react";
import {
  Ellipsis,
  FolderOpen,
  GitCompareArrows,
  Layers,
  PanelRight,
  Plus,
  SquareTerminal,
} from "lucide-react";
import { Button } from "./components/ui/button.js";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "./components/ui/dropdown-menu.js";
import { cn } from "./lib/utils.js";

type Tab = "files" | "changes" | "terminal";

/** Icon actions at the top right, like Claude's: + for a new agent, then the workspace panels. */
export function TopbarActions({
  canOpenTab,
  canOpenTerminal,
  canOpenPanel,
  panelTab,
  changeCount,
  terminalCount,
  onAgent,
  onPanel,
  leading,
  onBackground,
  backgroundOpen,
  backgroundRunning,
  canOpenDetails,
  detailsOpen,
  onDetails,
}: {
  canOpenTab: boolean;
  canOpenTerminal: boolean;
  canOpenPanel: boolean;
  /** The panel tab that is currently open, if any. */
  panelTab?: Tab;
  changeCount: number;
  /** Plain shells open in this chat. */
  terminalCount: number;
  onAgent(): void;
  onPanel(tab: Tab): void;
  /** Shown before the icons, for example the agent status pill. */
  leading?: React.ReactNode;
  /** Opens the panel for commands the agent left running in the background. */
  onBackground(): void;
  backgroundOpen: boolean;
  /** The agent has a command running in the background right now. */
  backgroundRunning: boolean;
  canOpenDetails: boolean;
  detailsOpen: boolean;
  onDetails(): void;
}): React.JSX.Element {
  const icon = "size-8 rounded-md text-muted-foreground hover:text-foreground";
  return (
    <div className="topbar-actions ml-auto flex shrink-0 items-center gap-0.5">
      {leading}
      <Button
        variant="ghost"
        size="icon"
        className={icon}
        aria-label="New agent tab"
        title="New agent"
        disabled={!canOpenTab}
        onClick={onAgent}
      >
        <Plus />
      </Button>
      <span className="mx-1 h-4 w-px bg-border" aria-hidden="true" />
      <Button
        variant="ghost"
        size="icon"
        className={cn("relative", icon, panelTab === "terminal" && "bg-accent text-foreground")}
        aria-label="Terminal"
        title="Terminal"
        aria-expanded={panelTab === "terminal"}
        disabled={!canOpenTerminal}
        onClick={() => onPanel("terminal")}
      >
        <SquareTerminal />
        {terminalCount > 0 && (
          <span className="absolute -right-0.5 -top-0.5 min-w-4 rounded-full bg-primary px-1 text-center text-[10px] font-semibold leading-4 text-primary-foreground">
            {terminalCount}
          </span>
        )}
      </Button>
      <Button
        variant="ghost"
        size="icon"
        className={cn(icon, panelTab === "files" && "bg-accent text-foreground")}
        aria-label="Browse files"
        title="Files"
        aria-expanded={panelTab === "files"}
        disabled={!canOpenPanel}
        onClick={() => onPanel("files")}
      >
        <FolderOpen />
      </Button>
      <Button
        variant="ghost"
        size="icon"
        className={cn("relative", icon, panelTab === "changes" && "bg-accent text-foreground")}
        aria-label="Review changes"
        title="Review"
        aria-expanded={panelTab === "changes"}
        disabled={!canOpenPanel}
        onClick={() => onPanel("changes")}
      >
        <GitCompareArrows />
        {changeCount > 0 && (
          <span className="absolute -right-0.5 -top-0.5 min-w-4 rounded-full bg-primary px-1 text-center text-[10px] font-semibold leading-4 text-primary-foreground">
            {changeCount}
          </span>
        )}
      </Button>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            size="icon"
            className={cn("relative", icon, backgroundOpen && "bg-accent text-foreground")}
            aria-label="More"
            title="More"
          >
            <Ellipsis />
            {backgroundRunning && (
              <span
                className="absolute top-1.5 right-1.5 size-1.5 rounded-full bg-positive"
                aria-hidden="true"
              />
            )}
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="min-w-[210px]">
          <DropdownMenuItem className="gap-2.5" onSelect={onBackground}>
            <Layers className="size-4 text-muted-foreground" />
            <span className="flex-1">Background tasks</span>
            {backgroundRunning && (
              <span className="size-1.5 rounded-full bg-positive" aria-label="Running" />
            )}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <Button
        variant="ghost"
        size="icon"
        className={cn(icon, detailsOpen && "bg-accent text-foreground")}
        aria-label="Chat details"
        title="Chat details"
        aria-expanded={detailsOpen}
        disabled={!canOpenDetails}
        onClick={onDetails}
      >
        <PanelRight />
      </Button>
    </div>
  );
}
