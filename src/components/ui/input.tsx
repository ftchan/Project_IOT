import * as React from "react"
import { cn } from "cn"

function Input({ className, type, ...props }: React.ComponentProps<"input">) {
  return (
    <input
      type={type}
      data-slot="input"
      className={cn(
        "h-10 w-full min-w-0 rounded-none border border-(--iot-control-border,var(--ef-rule)) bg-(--iot-control-bg,var(--ef-panel)) px-3 py-2 text-base text-foreground shadow-none transition-[border-color,background-color] duration-150 outline-none selection:bg-accent selection:text-accent-foreground file:inline-flex file:h-7 file:border-0 file:bg-transparent file:text-sm file:font-semibold file:text-foreground placeholder:text-muted-foreground hover:border-foreground focus-visible:border-foreground focus-visible:bg-card focus-visible:outline-2 focus-visible:outline-offset-[-1px] focus-visible:outline-ring disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-45 md:text-sm",
        "aria-invalid:border-foreground",
        className
      )}
      {...props}
    />
  )
}

export { Input }
