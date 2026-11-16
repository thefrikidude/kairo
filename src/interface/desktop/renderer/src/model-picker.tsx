import React from "react";
import { Check, ChevronDown } from "lucide-react";
import type { ChatConfigOption } from "../../shared/api.js";
import { Button } from "./components/ui/button.js";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "./components/ui/dropdown-menu.js";
import { cn } from "./lib/utils.js";
import { splitModels } from "./model-picker-model.js";

const nameOf = (option?: ChatConfigOption) =>
  option?.values.find((item) => item.value === option.current)?.name;

function Checked({ shown }: { shown: boolean }): React.JSX.Element {
  return <Check className={cn("size-4", shown ? "opacity-100" : "opacity-0")} aria-hidden="true" />;
}

/**
 * One picker for the model and how hard it thinks: the button shows both ("Sonnet 5.5 Medium"),
 * the menu lists the models, and an Effort row opens the levels.
 */
export function ModelPicker({
  model,
  effort,
  disabled,
  onChange,
}: {
  model?: ChatConfigOption;
  effort?: ChatConfigOption;
  disabled?: boolean;
  onChange(id: string, value: string): void;
}): React.JSX.Element | null {
  if (!model && !effort) return null;
  const { main, more } = splitModels(model?.values ?? []);
  const modelItem = (option: ChatConfigOption, item: { value: string; name: string }) => (
    <DropdownMenuItem
      key={item.value}
      className="gap-2"
      onSelect={() => item.value !== option.current && onChange(option.id, item.value)}
    >
      <span className="flex-1">{item.name}</span>
      <Checked shown={item.value === option.current} />
    </DropdownMenuItem>
  );
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          size="sm"
          className="h-8 max-w-64 gap-1.5 px-2 text-sm font-medium"
          aria-label="Model"
          disabled={disabled}
        >
          <span className="truncate">{nameOf(model) ?? nameOf(effort)}</span>
          {model && effort && (
            <span className="shrink-0 font-normal text-muted-foreground">{nameOf(effort)}</span>
          )}
          <ChevronDown className="size-4 text-muted-foreground" aria-hidden="true" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="max-h-[min(24rem,70vh)] min-w-60">
        {model && main.map((item) => modelItem(model, item))}
        {model && effort && <DropdownMenuSeparator />}
        {effort && (
          <DropdownMenuSub>
            <DropdownMenuSubTrigger>
              <span className="flex-1">Effort</span>
              <span className="text-muted-foreground">{nameOf(effort)}</span>
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent>
              {effort.values.map((item) => (
                <DropdownMenuItem
                  key={item.value}
                  className="gap-2"
                  onSelect={() => item.value !== effort.current && onChange(effort.id, item.value)}
                >
                  <span className="flex-1">{item.name}</span>
                  <Checked shown={item.value === effort.current} />
                </DropdownMenuItem>
              ))}
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        )}
        {model && more.length > 0 && (
          <DropdownMenuSub>
            <DropdownMenuSubTrigger>
              <span className="flex-1">More models</span>
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent className="max-h-[min(24rem,70vh)] min-w-52 overflow-y-auto">
              {more.map((item) => modelItem(model, item))}
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
