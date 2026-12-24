import type { ComponentProps } from "react";
import { buttonVariants } from "@appica/ui-react/button";

const CHIP_SIZE_CLASSES = {
  sm: "h-6 gap-0.75 rounded-xs px-2 text-xs has-data-[icon=end]:pe-1.5 has-data-[icon=start]:ps-1.5 [&_svg:not([class*='size-'])]:size-3.5",
  md: "h-8 gap-1 rounded-sm px-3 text-sm has-data-[icon=end]:pe-2 has-data-[icon=start]:ps-2 [&_svg:not([class*='size-'])]:size-4",
  lg: "h-10 gap-1.25 rounded-md px-3.5 text-base has-data-[icon=end]:pe-2.5 has-data-[icon=start]:ps-2.5 [&_svg:not([class*='size-'])]:size-4.5",
} as const;

export type ChipVariant = "soft" | "outline" | "primary" | "secondary" | "destructive";
export type ChipSize = keyof typeof CHIP_SIZE_CLASSES;

export interface ChipProps extends ComponentProps<"button"> {
  variant?: ChipVariant;
  size?: ChipSize;
}

export function Chip({
  className,
  variant = "soft",
  size = "md",
  type = "button",
  disabled,
  tabIndex,
  "aria-disabled": ariaDisabled,
  ...props
}: ChipProps) {
  const classes = [
    buttonVariants({ variant, size: null }),
    CHIP_SIZE_CLASSES[size],
    className,
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <button
      data-slot="chip"
      data-disabled={disabled ? "" : undefined}
      type={type}
      disabled={disabled}
      tabIndex={tabIndex ?? (disabled ? -1 : 0)}
      aria-disabled={ariaDisabled ?? (disabled ? true : undefined)}
      className={classes}
      {...props}
    />
  );
}
