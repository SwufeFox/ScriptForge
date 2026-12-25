"use client";

import type { ReactNode } from "react";
import { buttonVariants } from "@appica/ui-react/button";

interface SkipLinkProps {
  href?: string;
  children?: ReactNode;
}

export function SkipLink({ href = "#main-content", children = "跳至主要内容" }: SkipLinkProps) {
  return (
    <a
      href={href}
      className={buttonVariants({
        variant: "primary",
        size: "sm",
        className:
          "sf-skip-link sr-only not-focus:sr-only focus:not-sr-only focus:fixed focus:top-3 focus:start-3 focus:z-50 focus:h-8 focus:px-4 focus:shadow-lg",
      })}
    >
      {children}
    </a>
  );
}
