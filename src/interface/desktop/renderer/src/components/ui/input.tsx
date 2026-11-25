import * as React from "react";
import { cn } from "../../lib/utils.js";

function Input({ className, ...props }: React.ComponentProps<"input">): React.JSX.Element {
  return (
    <input
      className={cn(
        "h-8 w-full min-w-0 px-[11px] py-1 text-sm placeholder:text-muted-foreground rounded-lg border border-input bg-background text-foreground shadow-xs/5 outline-none transition-shadow focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/24 focus-visible:ring-inset disabled:opacity-64 dark:bg-input/32",
        className,
      )}
      {...props}
    />
  );
}

export { Input };
