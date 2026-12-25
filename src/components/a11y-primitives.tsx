"use client";

import {
  useEffect,
  useRef,
  useState,
  type ComponentPropsWithRef,
  type ComponentType,
  type ReactNode,
} from "react";
import { Button, type ButtonProps } from "@appica/ui-react/button";
import { DialogBody } from "@appica/ui-react/dialog";
import { ScrollArea, type ScrollAreaProps } from "@appica/ui-react/scroll-area";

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

function getPrimitiveSignature(children: ReactNode): string | null {
  if (children === null || children === undefined || typeof children === "boolean") {
    return "";
  }
  if (typeof children === "string" || typeof children === "number") {
    return String(children);
  }
  if (Array.isArray(children)) {
    let acc = "";
    for (const item of children) {
      const part = getPrimitiveSignature(item);
      if (part === null) return null;
      acc += part;
    }
    return acc;
  }
  return null;
}

export interface StatusRegionProps {
  as?: "div" | "span" | "p";
  children?: ReactNode;
  className?: string;
  /** Optional screen-reader-only prefix announced before active status content. */
  srPrefix?: string;
  /** Optional debounce delay in milliseconds to prevent speech-queue flooding during rapid updates. */
  debounceMs?: number;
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
  srPrefix,
  debounceMs,
}: StatusRegionProps) {
  const Component = as;
  const shouldDebounce = typeof debounceMs === "number" && debounceMs > 0;
  const [debouncedChildren, setDebouncedChildren] = useState<ReactNode>(children);
  const primitiveSignature = getPrimitiveSignature(children);
  const effectKey = primitiveSignature ?? children;

  useEffect(() => {
    if (!shouldDebounce) {
      return;
    }
    const timer = setTimeout(() => {
      setDebouncedChildren(children);
    }, debounceMs);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [effectKey, shouldDebounce, debounceMs]);

  if (shouldDebounce) {
    const visibleActive = hasRenderableContent(children);
    const debouncedActive = hasRenderableContent(debouncedChildren);
    return (
      <Component className={visibleActive ? className : "sr-only"}>
        {visibleActive ? <span aria-hidden="true">{children}</span> : null}
        <span role="status" aria-live="polite" aria-atomic="true" className="sr-only">
          {debouncedActive ? (
            <>
              {srPrefix ? <span>{srPrefix}</span> : null}
              {debouncedChildren}
            </>
          ) : null}
        </span>
      </Component>
    );
  }

  const active = hasRenderableContent(children);

  return (
    <Component
      role="status"
      aria-live="polite"
      aria-atomic="true"
      className={active ? className : "sr-only"}
    >
      {active ? (
        <>
          {srPrefix ? <span className="sr-only">{srPrefix}</span> : null}
          {children}
        </>
      ) : null}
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

export interface StatusBadgeProps {
  /** Full accessible status label exposed to assistive technology (and rendered visibly when `shortLabel` is omitted). */
  label: string;
  /** Optional compact visual text cue for tight layouts; paired with `sr-only` `label`. */
  shortLabel?: string;
  /** Optional decorative icon (`aria-hidden="true"`) displayed alongside the text cue. */
  icon?: ComponentType<{ className?: string; "aria-hidden"?: boolean | "true" | "false" }>;
  className?: string;
  iconClassName?: string;
}

/**
 * Compact status indicator that conveys state using non-color visual cues
 * (bordered pill + visible text/icon) paired with accessible text so status is
 * never communicated by color alone (WCAG 2.2 SC 1.1.1 & SC 1.4.1).
 */
export function StatusBadge({
  label,
  shortLabel,
  icon: Icon,
  className,
  iconClassName,
}: StatusBadgeProps) {
  const baseClass =
    "inline-flex shrink-0 items-center gap-0.5 rounded-full border border-primary-muted bg-primary-subtle px-1 py-0.5 font-sans text-xs font-medium leading-none text-foreground-intense";
  return (
    <span className={className ? `${baseClass} ${className}` : baseClass}>
      {Icon ? <Icon aria-hidden="true" className={iconClassName ?? "size-3"} /> : null}
      {shortLabel ? (
        <>
          <span aria-hidden="true">{shortLabel}</span>
          <span className="sr-only">{label}</span>
        </>
      ) : (
        label
      )}
    </span>
  );
}

export interface ToggleButtonProps extends Omit<ButtonProps, "aria-pressed"> {
  pressed: boolean;
  pressedVariant?: ButtonProps["variant"];
  unpressedVariant?: ButtonProps["variant"];
}

/**
 * Toggleable wrapper around Appica UI `Button` that requires an explicit
 * boolean `pressed` state, emits `aria-pressed`, and applies visible pressed
 * styling (WCAG 2.2 SC 4.1.2).
 */
export function ToggleButton({
  pressed,
  variant,
  pressedVariant = "soft",
  unpressedVariant = "ghost",
  type = "button",
  className,
  ...props
}: ToggleButtonProps) {
  const pressedClass = pressed
    ? "ring-1 ring-border-strong text-foreground-intense"
    : undefined;
  return (
    <Button
      type={type}
      aria-pressed={pressed}
      data-pressed={pressed || undefined}
      variant={variant ?? (pressed ? pressedVariant : unpressedVariant)}
      className={
        pressedClass
          ? className
            ? `${pressedClass} ${className}`
            : pressedClass
          : className
      }
      {...props}
    />
  );
}
export interface SelectableRowButtonProps
  extends Omit<ComponentPropsWithRef<"button">, "type" | "aria-current" | "aria-pressed"> {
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

export type NonEmptyLabel<T extends string> = TrimSpaces<T> extends "" ? never : T;

export type ScrollRegionRole = "region" | "log";

export type AccessibleScrollAreaProps<TLabel extends string = string> = Omit<
  ScrollAreaProps,
  "viewportProps"
> & {
  label: NonEmptyLabel<TLabel>;
  role?: ScrollRegionRole;
  viewportProps?: Omit<NonNullable<ScrollAreaProps["viewportProps"]>, "aria-label" | "role">;
};

/**
 * Accessible wrapper around Appica UI `ScrollArea` that requires a non-empty
 * `label` and forwards `role` (defaulting to `"region"`) and `aria-label` to
 * the focusable scroll viewport (WCAG 2.2 SC 4.1.2).
 */
export function AccessibleScrollArea<TLabel extends string = string>({
  label,
  role = "region",
  viewportProps,
  ...props
}: AccessibleScrollAreaProps<TLabel>) {
  return (
    <ScrollArea
      {...props}
      viewportProps={{
        ...viewportProps,
        role,
        "aria-label": label,
      }}
    />
  );
}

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

const DialogBodyWithRef = DialogBody as ComponentType<ComponentPropsWithRef<"div">>;

export interface ScrollableDialogBodyProps extends ComponentPropsWithRef<"div"> {
  /** Optional accessible name exposed when the dialog body becomes keyboard-scrollable. */
  label?: string;
}

/**
 * Shared scrollable dialog body primitive built on `@appica/ui-react/dialog`'s
 * `DialogBody`. Constrains flex height (`min-h-0 flex-1`), enables contained
 * vertical scrolling (`overflow-y-auto overscroll-contain`), and exposes
 * keyboard focus (`tabIndex={0}` + `.sf-scroll-region` focus ring) whenever
 * content overflows vertically (WCAG 2.2 SC 1.4.10 & SC 1.4.4).
 */
export function ScrollableDialogBody({
  className,
  children,
  label,
  role,
  tabIndex,
  ref: forwardedRef,
  "aria-label": ariaLabel,
  ...rest
}: ScrollableDialogBodyProps) {
  const internalRef = useRef<HTMLDivElement | null>(null);
  const [overflowing, setOverflowing] = useState(false);

  const setRefs = (node: HTMLDivElement | null) => {
    internalRef.current = node;
    if (typeof forwardedRef === "function") {
      forwardedRef(node);
    } else if (forwardedRef) {
      forwardedRef.current = node;
    }
  };

  useEffect(() => {
    const el = internalRef.current;
    if (!el) return;

    const updateOverflow = () => {
      const next = el.scrollHeight > el.clientHeight + 1;
      setOverflowing((prev) => (prev === next ? prev : next));
    };

    updateOverflow();

    const resizeObserver =
      typeof ResizeObserver !== "undefined" ? new ResizeObserver(updateOverflow) : null;
    resizeObserver?.observe(el);

    const mutationObserver =
      typeof MutationObserver !== "undefined" ? new MutationObserver(updateOverflow) : null;
    mutationObserver?.observe(el, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
    });

    window.addEventListener("resize", updateOverflow);
    return () => {
      resizeObserver?.disconnect();
      mutationObserver?.disconnect();
      window.removeEventListener("resize", updateOverflow);
    };
  }, [children]);

  const resolvedTabIndex = tabIndex ?? (overflowing ? 0 : undefined);
  const resolvedLabel = label ?? ariaLabel;
  const resolvedRole =
    role ?? (resolvedTabIndex !== undefined && resolvedLabel ? "region" : undefined);
  const baseClass = "sf-scroll-region min-h-0 flex-1 overflow-y-auto overscroll-contain";

  return (
    <DialogBodyWithRef
      ref={setRefs}
      role={resolvedRole}
      tabIndex={resolvedTabIndex}
      aria-label={resolvedLabel}
      className={className ? `${baseClass} ${className}` : baseClass}
      {...rest}
    >
      {children}
    </DialogBodyWithRef>
  );
}
