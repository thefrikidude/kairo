import * as React from "react";
import { cn } from "../../lib/utils.js";

/** A styled native <select>: forms and the Electron smoke scripts rely on its real `.value`/options. */
function NativeSelect({ className, ...props }: React.ComponentProps<"select">): React.JSX.Element {
  return (
    <select
      className={cn(
        "h-8 w-full min-w-0 px-2 py-0 text-sm leading-8 rounded-lg border border-input bg-background text-foreground shadow-xs/5 outline-none transition-shadow focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/24 focus-visible:ring-inset disabled:opacity-64 dark:bg-input/32",
        className,
      )}
      {...props}
    />
  );
}

export { NativeSelect };
