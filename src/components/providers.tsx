"use client";

import type { ReactNode } from "react";
import { ThemeProvider } from "@appica/ui-react/providers/theme-provider";

export function Providers({ children }: { children: ReactNode }) {
  return (
    <ThemeProvider defaultTheme="system" enableSystem>
      {children}
    </ThemeProvider>
  );
}
