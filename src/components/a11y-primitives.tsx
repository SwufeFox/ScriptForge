"use client";

import type { ComponentPropsWithoutRef, ComponentType, ReactNode } from "react";
import { Chip, type ChipProps } from "@appica/ui-react/chip";

export type VisibleLabelInput = string | ReadonlyArray<string | null | undefined>;

const ASCII_WORD_CHAR = /[A-Za-z0-9]/;

/**
 * Collapses ASCII and full-width whitespace runs into a single space and trims
 * leading/trailing whitespace so visible labels and accessible names compare
 * consistently across Chinese and Latin copy.
 */
export function normalizeAccessibleText(text: string): string {
  return text.replace(/[\s\u3000]+/g, " ").trim();
}

function normalizeVisibleLabel(visibleLabel: VisibleLabelInput): string {
  if (typeof visibleLabel === "string") {
    return normalizeAccessibleText(visibleLabel);
  }
  return visibleLabel
    .map((part) => (typeof part === "string" ? normalizeAccessibleText(part) : ""))
    .filter((part) => part.length > 0)
    .join(" ");
}

function startsWithVisibleLabel(visible: string, candidate: string): boolean {
  const lowerVisible = visible.toLowerCase();
  const lowerCandidate = candidate.toLowerCase();
  if (!lowerCandidate.startsWith(lowerVisible)) {
    return false;
  }
  if (candidate.length === visible.length) {
    return true;
  }
  const lastVisibleChar = visible[visible.length - 1];
  const nextCandidateChar = candidate[visible.length];
  if (ASCII_WORD_CHAR.test(lastVisibleChar) && ASCII_WORD_CHAR.test(nextCandidateChar)) {
    return false;
  }
  return true;
}

/**
 * Builds an accessible name that begins with the normalized visible label text
 * in visual order, satisfying WCAG 2.2 SC 2.5.3 (Label in Name):
 * - W3C Technique G211 when no distinct trailing context is supplied.
 * - W3C Technique G208 when appending trailing context, preserving natural
 *   prefix continuations and normalizing Common Failure F96 patterns so the
 *   visible label is never omitted or split.
 */
export function buildAccessibleLabel(
  visibleLabel: VisibleLabelInput,
  trailingContext?: string | null,
): string {
  const base = normalizeVisibleLabel(visibleLabel);
  const context = typeof trailingContext === "string" ? normalizeAccessibleText(trailingContext) : "";
  if (!base) {
    return context;
  }
  if (!context || context.toLowerCase() === base.toLowerCase()) {
    return base;
  }
  if (startsWithVisibleLabel(base, context)) {
    return context;
  }
  return `${base} ${context}`;
}

/**
 * Checks WCAG 2.2 SC 2.5.3 Label in Name containment, rejecting Common Failure
 * F96 patterns where the accessible name omits, splits, or reorders visible
 * label text.
 */
export function hasLabelInName(visibleLabel: VisibleLabelInput, accessibleName: string): boolean {
  const visible = normalizeVisibleLabel(visibleLabel);
  if (!visible) {
    return true;
  }
  const accessible = normalizeAccessibleText(accessibleName);
  if (!accessible) {
    return false;
  }
  return accessible.toLowerCase().includes(visible.toLowerCase());
}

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
