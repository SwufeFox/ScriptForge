import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent } from "react";

export type RovingOrientation = "both" | "horizontal" | "vertical";

export interface UseRovingFocusOptions {
  items: readonly string[];
  preferredId?: string | null;
  orientation?: RovingOrientation;
  loop?: boolean;
}

function isElementDisabled(element: Element | null | undefined): boolean {
  if (!element) return true;
  if (element.hasAttribute("disabled")) return true;
  if (element.getAttribute("aria-disabled") === "true") return true;
  return false;
}

export function useRovingFocus<T extends HTMLElement | SVGElement = HTMLElement | SVGElement>({
  items,
  preferredId = null,
  orientation = "both",
  loop = true,
}: UseRovingFocusOptions) {
  const [activeId, setActiveId] = useState<string | null>(preferredId ?? items[0] ?? null);
  const elementsRef = useRef<Map<string, T | null>>(new Map());
  const registerCallbacksRef = useRef<Map<string, (node: T | null) => void>>(new Map());

  const resolvedActiveId = useMemo(() => {
    if (activeId && items.includes(activeId)) return activeId;
    if (preferredId && items.includes(preferredId)) return preferredId;
    return items[0] ?? null;
  }, [activeId, items, preferredId]);

  useEffect(() => {
    const activeIds = new Set(items);
    for (const id of registerCallbacksRef.current.keys()) {
      if (!activeIds.has(id)) {
        registerCallbacksRef.current.delete(id);
      }
    }
    for (const id of elementsRef.current.keys()) {
      if (!activeIds.has(id)) {
        elementsRef.current.delete(id);
      }
    }
  }, [items]);

  const registerItem = useCallback((id: string) => {
    let callback = registerCallbacksRef.current.get(id);
    if (!callback) {
      callback = (node: T | null) => {
        if (node) {
          elementsRef.current.set(id, node);
        } else {
          elementsRef.current.delete(id);
        }
      };
      registerCallbacksRef.current.set(id, callback);
    }
    return callback;
  }, []);

  const focusItem = useCallback((id: string) => {
    setActiveId(id);
    const el = elementsRef.current.get(id);
    if (el && !isElementDisabled(el)) {
      el.focus();
      return true;
    }
    return false;
  }, []);

  const getTabIndex = useCallback(
    (id: string): 0 | -1 => (id === resolvedActiveId ? 0 : -1),
    [resolvedActiveId],
  );

  const findNextEnabled = useCallback(
    (startIndex: number, step: 1 | -1): string | null => {
      const count = items.length;
      if (count === 0) return null;
      for (let offset = 1; offset <= count; offset++) {
        const rawIndex = startIndex + step * offset;
        if (!loop && (rawIndex < 0 || rawIndex >= count)) return null;
        const candidateIndex = ((rawIndex % count) + count) % count;
        const candidateId = items[candidateIndex];
        const candidateEl = elementsRef.current.get(candidateId);
        if (!isElementDisabled(candidateEl)) return candidateId;
      }
      return null;
    },
    [items, loop],
  );

  const findBoundaryEnabled = useCallback(
    (fromEnd: boolean): string | null => {
      const ordered = fromEnd ? [...items].reverse() : items;
      for (const candidateId of ordered) {
        const candidateEl = elementsRef.current.get(candidateId);
        if (!isElementDisabled(candidateEl)) return candidateId;
      }
      return null;
    },
    [items],
  );

  const handleKeyDown = useCallback(
    (id: string, event: KeyboardEvent): boolean => {
      if (event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) {
        return false;
      }

      const currentIndex = items.indexOf(id);
      if (currentIndex === -1) return false;

      const allowHorizontal = orientation === "both" || orientation === "horizontal";
      const allowVertical = orientation === "both" || orientation === "vertical";

      let targetId: string | null = null;
      if (
        (allowHorizontal && event.key === "ArrowRight") ||
        (allowVertical && event.key === "ArrowDown")
      ) {
        targetId = findNextEnabled(currentIndex, 1);
      } else if (
        (allowHorizontal && event.key === "ArrowLeft") ||
        (allowVertical && event.key === "ArrowUp")
      ) {
        targetId = findNextEnabled(currentIndex, -1);
      } else if (event.key === "Home") {
        targetId = findBoundaryEnabled(false);
      } else if (event.key === "End") {
        targetId = findBoundaryEnabled(true);
      } else {
        return false;
      }

      if (!targetId) return false;
      event.preventDefault();
      event.stopPropagation();
      return focusItem(targetId);
    },
    [items, orientation, findNextEnabled, findBoundaryEnabled, focusItem],
  );

  return {
    activeId: resolvedActiveId,
    setActiveId,
    registerItem,
    getTabIndex,
    focusItem,
    handleKeyDown,
  };
}
