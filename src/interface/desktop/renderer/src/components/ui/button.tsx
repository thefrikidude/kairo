import * as React from "react";
import { Slot } from "radix-ui";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "../../lib/utils.js";

const buttonVariants = cva(
  "inline-flex shrink-0 items-center justify-center gap-2 whitespace-nowrap rounded-lg border border-transparent text-sm font-medium transition-[color,background-color,border-color,box-shadow] outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset disabled:pointer-events-none disabled:opacity-64 [&_svg]:pointer-events-none [&_svg]:size-4 [&_svg]:shrink-0",
  {
    variants: {
      variant: {
        // Button variants: a lit top edge on primary, input-tinted outlines.
        default:
          "border-primary bg-primary text-primary-foreground shadow-xs shadow-primary/24 inset-shadow-[0_1px_rgb(255_255_255/16%)] hover:bg-primary/90 active:inset-shadow-[0_1px_rgb(0_0_0/8%)]",
        outline:
          "border-input bg-popover text-foreground shadow-xs/5 hover:bg-accent/50 data-[state=open]:bg-accent dark:bg-input/32 dark:hover:bg-input/64",
        ghost: "bg-transparent hover:bg-accent data-[state=open]:bg-accent",
        destructive:
          "border-input bg-popover text-destructive shadow-xs/5 hover:border-destructive/32 hover:bg-destructive/4 dark:bg-input/32",
      },
      size: {
        default: "h-8 px-[11px]",
        sm: "h-7 gap-1.5 px-[9px]",
        icon: "size-8",
      },
    },
    defaultVariants: { variant: "default", size: "default" },
  },
);

function Button({
  className,
  variant,
  size,
  asChild = false,
  ...props
}: React.ComponentProps<"button"> &
  VariantProps<typeof buttonVariants> & { asChild?: boolean }): React.JSX.Element {
  const Comp = asChild ? Slot.Root : "button";
  return <Comp className={cn(buttonVariants({ variant, size }), className)} {...props} />;
}

export { Button, buttonVariants };
