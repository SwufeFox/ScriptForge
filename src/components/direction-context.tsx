"use client";

import { createContext, useContext } from "react";
import type { AgentTarget } from "../types/api";
import type { LiveOutput } from "../features/workspace/live-output";

export interface Direction {
  aim: (target: AgentTarget) => void;
  target?: AgentTarget;
  running: boolean;
  reading: Set<number>;
  live: LiveOutput;
}

export const DirectionContext = createContext<Direction | null>(null);

export function useDirection() {
  const value = useContext(DirectionContext);
  if (!value) throw new Error("缺少工作区上下文");
  return value;
}
