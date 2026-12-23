"use client";

import { Chip, type ChipProps } from "@appica/ui-react/chip";

export interface ToggleChipProps extends Omit<ChipProps, "aria-pressed"> {
  pressed: boolean;
}

/**
 * Toggleable wrapper around Appica UI `Chip` that requires an explicit boolean
 * `pressed` state and exposes `aria-pressed`.
 */
export function ToggleChip({ pressed, variant, ...props }: ToggleChipProps) {
  return (
    <Chip
      aria-pressed={pressed}
      variant={variant ?? (pressed ? "primary" : "outline")}
      {...props}
    />
  );
}
