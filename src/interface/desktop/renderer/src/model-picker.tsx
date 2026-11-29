import React, { useId, useMemo, useState } from "react";
import { Popover } from "radix-ui";
import { Check, ChevronDown, ChevronRight, Search } from "lucide-react";
import type { ChatConfigOption } from "../../shared/api.js";
import { Button } from "./components/ui/button.js";
import { useListbox } from "./listbox.js";
import { cn } from "./lib/utils.js";
import { splitModels } from "./model-picker-model.js";

const nameOf = (option?: ChatConfigOption) =>
  option?.values.find((item) => item.value === option.current)?.name;

const optionClass = (selected: boolean, active: boolean) =>
  cn(
    "flex w-full cursor-pointer items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-[13px] transition-colors outline-none hover:bg-accent focus-visible:bg-accent disabled:pointer-events-none disabled:opacity-50",
    selected ? "bg-foreground/[0.08] font-medium text-foreground" : "text-foreground/90",
    active && "bg-accent",
  );

/** A listbox that takes focus itself; the active option starts on the selected one. */
const focusableList = (list: ReturnType<typeof useListbox>) => ({
  ref: list.listRef,
  tabIndex: 0,
  "aria-activedescendant": list.activeId,
  onKeyDown: list.onKeyDown,
  onFocus: (event: React.FocusEvent<HTMLDivElement>) => {
    if (list.activeId || event.target !== event.currentTarget) return;
    const first =
      event.currentTarget.querySelector<HTMLElement>('[role="option"][aria-selected="true"]') ??
      event.currentTarget.querySelector<HTMLElement>('[role="option"]:not([disabled])');
    list.setActiveId(first?.id);
  },
  onBlur: () => list.setActiveId(undefined),
});

/**
 * Unified composer picker for agent, model, and effort level: one trigger button opens a
 * structured multi-column popover with agents on the left, searchable models in the middle,
 * and effort levels on the right.
 */
export function ModelPicker({
  agents = [],
  agentId,
  onAgent,
  agentDisabled,
  model,
  effort,
  disabled,
  onChange,
}: {
  agents?: { id: string; name: string }[];
  agentId?: string;
  onAgent?(id: string): void;
  agentDisabled?: boolean;
  model?: ChatConfigOption;
  effort?: ChatConfigOption;
  disabled?: boolean;
  onChange(id: string, value: string): void;
}): React.JSX.Element | null {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [showMore, setShowMore] = useState(false);
  const baseId = useId();
  const agentList = useListbox();
  const modelList = useListbox();
  const effortList = useListbox();
  // Values can hold spaces, which an id cannot, so options are named by position.
  const optionId = (kind: string, index: number) => `${baseId}-${kind}-${index}`;

  const { main, more } = useMemo(() => splitModels(model?.values ?? []), [model?.values]);
  const needle = query.trim().toLowerCase();
  const filtered = useMemo(() => {
    if (!model) return [];
    if (!needle) return main;
    return model.values.filter(
      (item) =>
        item.name.toLowerCase().includes(needle) || item.value.toLowerCase().includes(needle),
    );
  }, [model, main, needle]);

  const activeAgent = agents.find((item) => item.id === agentId);
  const hasAgents = agents.length > 0 && !!onAgent;
  if (!hasAgents && !model && !effort) return null;

  const modelName = nameOf(model);
  const effortName = nameOf(effort);
  const showAgentPrefix =
    activeAgent && modelName && !modelName.toLowerCase().startsWith(activeAgent.name.toLowerCase());

  const pickModel = (value: string, close: boolean) => {
    if (model && value !== model.current) onChange(model.id, value);
    if (close) setOpen(false);
  };

  const pickEffort = (value: string) => {
    if (effort && value !== effort.current) onChange(effort.id, value);
  };

  const modelRow = (item: { value: string; name: string }) => {
    const selected = item.value === model?.current;
    const id = optionId(
      "model",
      model?.values.findIndex((entry) => entry.value === item.value) ?? -1,
    );
    return (
      <button
        key={item.value}
        id={id}
        type="button"
        role="option"
        tabIndex={-1}
        aria-selected={selected}
        disabled={disabled}
        onClick={() => pickModel(item.value, !effort)}
        className={optionClass(selected, modelList.activeId === id)}
      >
        <span className="min-w-0 flex-1 truncate">{item.name}</span>
        {selected && <Check className="size-3.5 shrink-0 text-foreground" aria-hidden="true" />}
      </button>
    );
  };

  return (
    <Popover.Root
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) {
          setQuery("");
          setShowMore(false);
          modelList.setActiveId(undefined);
        }
      }}
    >
      <Popover.Trigger asChild>
        <Button
          variant="ghost"
          size="sm"
          className="h-7 max-w-72 gap-1.5 rounded-lg px-2 text-[13px] font-medium text-foreground/90 hover:text-foreground"
          aria-label={model || effort ? "Model" : "Agent"}
          disabled={hasAgents ? agentDisabled && disabled : disabled}
        >
          {showAgentPrefix && (
            <span className="shrink-0 font-normal text-muted-foreground">{activeAgent.name}</span>
          )}
          <span className="truncate">
            {modelName ?? effortName ?? activeAgent?.name ?? "No agents installed"}
          </span>
          {model && effortName && (
            <span className="shrink-0 font-normal text-muted-foreground">{effortName}</span>
          )}
          <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
        </Button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          side="top"
          align="end"
          sideOffset={10}
          className="dropdown-glass z-50 overflow-hidden rounded-xl text-popover-foreground data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95"
        >
          <div className="flex">
            {hasAgents && (
              <div
                className={cn(
                  "flex flex-col",
                  model || effort ? "w-[152px] border-r border-border" : "w-[216px]",
                )}
              >
                <div className="flex h-9 items-center border-b border-border px-3">
                  <span className="text-xs font-medium text-muted-foreground">Agent</span>
                </div>
                <div
                  role="listbox"
                  aria-label="Agents"
                  {...focusableList(agentList)}
                  className="flex max-h-[264px] flex-col gap-0.5 overflow-y-auto p-1.5 outline-none"
                >
                  {agents.map((item, index) => {
                    const selected = item.id === agentId;
                    const id = optionId("agent", index);
                    return (
                      <button
                        key={item.id}
                        id={id}
                        type="button"
                        role="option"
                        tabIndex={-1}
                        aria-selected={selected}
                        disabled={agentDisabled}
                        onClick={() => {
                          if (!selected) onAgent(item.id);
                          if (!model && !effort) setOpen(false);
                        }}
                        className={optionClass(selected, agentList.activeId === id)}
                      >
                        <span className="min-w-0 flex-1 truncate">{item.name}</span>
                        {selected && (
                          <Check className="size-3.5 shrink-0 text-foreground" aria-hidden="true" />
                        )}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
            {model && (
              <div className="flex w-[256px] flex-col">
                <div className="flex h-9 items-center gap-2 border-b border-border px-3">
                  <Search className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                  <input
                    type="text"
                    role="combobox"
                    aria-label="Search models"
                    aria-expanded="true"
                    aria-controls={`${baseId}-models`}
                    aria-autocomplete="list"
                    aria-activedescendant={modelList.activeId}
                    placeholder="Search models…"
                    autoFocus
                    value={query}
                    onChange={(event) => {
                      setQuery(event.target.value);
                      modelList.setActiveId(undefined);
                    }}
                    onKeyDown={(event) => {
                      modelList.onKeyDown(event);
                      if (event.defaultPrevented) return;
                      if (event.key === "Enter" && filtered[0]) {
                        event.preventDefault();
                        pickModel(filtered[0].value, true);
                      }
                    }}
                    className="w-full min-w-0 border-0 bg-transparent text-[13px] text-foreground outline-none placeholder:text-muted-foreground/70"
                  />
                </div>
                <div className="flex max-h-[264px] flex-col gap-0.5 overflow-y-auto p-1.5">
                  <div
                    ref={modelList.listRef}
                    id={`${baseId}-models`}
                    role="listbox"
                    aria-label="Models"
                    className="flex flex-col gap-0.5"
                  >
                    {filtered.map(modelRow)}
                    {!needle && showMore && more.map(modelRow)}
                  </div>
                  {!filtered.length && (
                    <p className="m-0 px-2.5 py-4 text-center text-xs text-muted-foreground">
                      No models match.
                    </p>
                  )}
                  {!needle && more.length > 0 && (
                    <button
                      type="button"
                      aria-expanded={showMore}
                      onClick={() => setShowMore((value) => !value)}
                      className="mt-1 flex w-full cursor-pointer items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-left text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                    >
                      {showMore ? (
                        <ChevronDown className="size-3.5 shrink-0" aria-hidden="true" />
                      ) : (
                        <ChevronRight className="size-3.5 shrink-0" aria-hidden="true" />
                      )}
                      <span>{showMore ? "Fewer models" : `More models (${more.length})`}</span>
                    </button>
                  )}
                </div>
              </div>
            )}
            {effort && (
              <div className={cn("flex w-[148px] flex-col", model && "border-l border-border")}>
                <div className="flex h-9 items-center justify-between gap-2 border-b border-border px-3">
                  <span className="text-xs font-medium text-muted-foreground">Effort</span>
                  {modelName && (
                    <span className="truncate text-[11px] text-muted-foreground/75">
                      {modelName}
                    </span>
                  )}
                </div>
                <div
                  role="listbox"
                  aria-label="Effort"
                  {...focusableList(effortList)}
                  className="flex flex-col gap-0.5 p-1.5 outline-none"
                >
                  {effort.values.map((item, index) => {
                    const selected = item.value === effort.current;
                    const id = optionId("effort", index);
                    return (
                      <button
                        key={item.value}
                        id={id}
                        type="button"
                        role="option"
                        tabIndex={-1}
                        aria-selected={selected}
                        disabled={disabled}
                        onClick={() => pickEffort(item.value)}
                        className={optionClass(selected, effortList.activeId === id)}
                      >
                        <span className="truncate">{item.name}</span>
                        {selected && (
                          <Check className="size-3.5 shrink-0 text-foreground" aria-hidden="true" />
                        )}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
