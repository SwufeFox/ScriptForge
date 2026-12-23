"use client";

import type { ComponentPropsWithoutRef, ComponentPropsWithRef, ComponentType, ReactNode } from "react";
import { Chip, type ChipProps } from "@appica/ui-react/chip";

function hasRenderableContent(children: ReactNode): boolean {
  if (children === null || children === undefined || typeof children === "boolean") {
    return false;
  }
  if (typeof children === "string") {
    return children.trim().length > 0;
  }
  if (Array.isArray(children)) {
    return children.some(hasRenderableContent);
  }
  return true;
}

export interface StatusRegionProps {
  as?: "div" | "span" | "p";
  children?: ReactNode;
  className?: string;
}

/**
 * Keeps a polite `role="status"` live region mounted in the DOM so assistive
 * technologies reliably announce dynamic text updates without shifting focus.
 * When empty, falls back to `sr-only` so layout spacing and flex gaps remain
 * unaffected.
 */
export function StatusRegion({
  as = "div",
  children,
  className,
}: StatusRegionProps) {
  const Component = as;
  const active = hasRenderableContent(children);
  return (
    <Component
      role="status"
      aria-live="polite"
      aria-atomic="true"
      className={active ? className : "sr-only"}
    >
      {active ? children : null}
    </Component>
  );
}

export interface StatusIconProps {
  icon: ComponentType<{ className?: string; "aria-hidden"?: boolean | "true" | "false" }>;
  label: string;
  className?: string;
  iconClassName?: string;
}

/**
 * Renders a decorative icon (`aria-hidden="true"`) paired with a sibling
 * `sr-only` text alternative so icon libraries that default to
 * `aria-hidden="true"` never hide meaningful status information.
 */
export function StatusIcon({
  icon: Icon,
  label,
  className,
  iconClassName,
}: StatusIconProps) {
  return (
    <span className={className ? `inline-flex items-center ${className}` : "inline-flex items-center"}>
      <Icon aria-hidden="true" className={iconClassName} />
      <span className="sr-only">{label}</span>
    </span>
  );
}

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

export interface SelectableRowButtonProps
  extends Omit<ComponentPropsWithoutRef<"button">, "type" | "aria-current" | "aria-pressed"> {
  selected: boolean;
  selectionMode?: "current" | "pressed";
}

/**
 * Selectable list-row button that requires an explicit boolean `selected` prop
 * and emits `aria-current="true"` or `aria-pressed`.
 */
export function SelectableRowButton({
  selected,
  selectionMode = "current",
  className,
  ...props
}: SelectableRowButtonProps) {
  const stateClass = selected
    ? "bg-background-muted ring-1 ring-border-strong"
    : "hover:bg-background-subtle";
  return (
    <button
      type="button"
      aria-current={selectionMode === "current" ? (selected ? "true" : undefined) : undefined}
      aria-pressed={selectionMode === "pressed" ? selected : undefined}
      className={`flex w-full items-center justify-between gap-2 rounded-lg px-3 py-2 text-left transition-colors ${stateClass}${className ? ` ${className}` : ""}`}
      {...props}
    />
  );
}

type TrimSpaces<T extends string> = T extends ` ${infer Rest}`
  ? TrimSpaces<Rest>
  : T extends `${infer Rest} `
    ? TrimSpaces<Rest>
    : T;

type NonEmptyLabel<T extends string> = TrimSpaces<T> extends "" ? never : T;

export type ScrollRegionRole = "region" | "log";

interface ScrollRegionBaseProps<TLabel extends string = string> {
  label: NonEmptyLabel<TLabel>;
  role?: ScrollRegionRole;
}

export type ScrollRegionProps<TLabel extends string = string> =
  | (ScrollRegionBaseProps<TLabel> & { as?: "div" } & Omit<ComponentPropsWithRef<"div">, "aria-label" | "role" | "tabIndex">)
  | (ScrollRegionBaseProps<TLabel> & { as: "blockquote" } & Omit<ComponentPropsWithRef<"blockquote">, "aria-label" | "role" | "tabIndex">);

/**
 * Keyboard-operable scrollable container that enforces `tabIndex={0}`, a valid
 * `region` or `log` role, a required non-empty accessible name (`aria-label`),
 * and the shared `.sf-scroll-region` `:focus-visible` indicator.
 */
export function ScrollRegion<TLabel extends string = string>(props: ScrollRegionProps<TLabel>) {
  if (props.as === "blockquote") {
    const { as: _as, label, role = "region", className, ...rest } = props;
    return (
      <blockquote
        tabIndex={0}
        role={role}
        aria-label={label}
        className={className ? `sf-scroll-region ${className}` : "sf-scroll-region"}
        {...rest}
      />
    );
  }
  const { as: _as, label, role = "region", className, ...rest } = props;
  return (
    <div
      tabIndex={0}
      role={role}
      aria-label={label}
      className={className ? `sf-scroll-region ${className}` : "sf-scroll-region"}
      {...rest}
    />
  );
}
