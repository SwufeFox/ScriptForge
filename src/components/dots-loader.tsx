import type { ComponentProps } from "react";

const STATIC_DOT_CX = [4, 14, 24] as const;

export interface LoaderProps extends Omit<ComponentProps<"span">, "children"> {
  variant?: "dots";
  currentColor?: boolean;
}

export function Loader({
  variant: _variant = "dots",
  currentColor = false,
  role,
  "aria-label": ariaLabel,
  "aria-hidden": _ariaHidden,
  className,
  ...props
}: LoaderProps) {
  const isStatus = role === "status";
  const statusLabel = ariaLabel?.trim() || "加载中";
  const classes = [
    "inline-flex shrink-0 items-center justify-center align-middle",
    className,
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <span
      data-slot="loader"
      role={isStatus ? "status" : role}
      aria-hidden={isStatus ? undefined : "true"}
      className={classes}
      {...props}
    >
      <svg
        width="0.8em"
        height="0.35em"
        viewBox="0 0 28 12"
        fill="currentColor"
        aria-hidden="true"
        className={`size-[1em] h-[0.35em]! w-[0.8em]! ${currentColor ? "text-current" : "text-primary"}`}
      >
        {STATIC_DOT_CX.map((cx) => (
          <circle key={cx} cx={cx} cy={6} r={4} className="sf-loader-dot" />
        ))}
      </svg>
      {isStatus ? <span className="sr-only">{statusLabel}</span> : null}
    </span>
  );
}
