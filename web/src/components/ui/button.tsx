import * as React from "react"
import { cva, type VariantProps } from "class-variance-authority"
import { cn } from "@/lib/utils"
import { Slot } from "@radix-ui/react-slot"

const buttonVariants = cva(
  "inline-flex shrink-0 items-center justify-center gap-2 rounded-lg text-[13px]/5 font-normal whitespace-nowrap transition-colors disabled:pointer-events-none aria-invalid:border-destructive aria-invalid:ring-destructive/20 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
  {
    variants: {
      variant: {
        default: "bg-primary text-primary-foreground hover:bg-[#333333] active:bg-primary",
        destructive:
          "bg-[var(--button-danger-bg)] text-destructive hover:bg-[var(--button-danger-hover)] active:bg-[var(--button-danger-active)]",
        outline:
          "border border-transparent bg-background text-foreground shadow-[inset_0_0_0_0.5px_var(--border)] hover:bg-accent active:bg-[var(--border)] disabled:shadow-none",
        secondary:
          "bg-accent text-foreground hover:bg-[var(--button-secondary-hover)] active:bg-[var(--border)]",
        ghost:
          "hover:bg-accent active:bg-[var(--border)] disabled:opacity-50",
      },
      size: {
        default: "h-9 px-3",
        xs: "h-8 px-2",
        sm: "h-8 px-3",
        lg: "h-10 rounded-lg px-6 has-[>svg]:px-4",
        icon: "size-9",
        "icon-sm": "size-8",
        "icon-lg": "size-10",
      },
    },
    compoundVariants: [
      {
        variant: ["default", "destructive", "outline", "secondary"],
        class: "disabled:border-transparent disabled:bg-secondary disabled:text-[var(--muted-text)]",
      },
    ],
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  }
)

function Button({
  className,
  variant = "default",
  size = "default",
  asChild = false,
  ...props
}: React.ComponentProps<"button"> &
  VariantProps<typeof buttonVariants> & {
    asChild?: boolean
  }) {
  const Comp = asChild ? Slot : "button"

  return (
    <Comp
      data-slot="button"
      data-variant={variant}
      data-size={size}
      className={cn(buttonVariants({ variant, size, className }))}
      {...props}
    />
  )
}

export { Button, buttonVariants }
