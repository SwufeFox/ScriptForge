import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent } from "react";

export type RovingOrientation = "both" | "horizontal" | "vertical";

export interface UseRovingFocusOptions {
  items: readonly string[];
  preferredId?: string | null;
  orientation?: RovingOrientation;
  loop?: boolean;
  disabledIds?: readonly string[] | ReadonlySet<string>;
  isDisabled?: (id: string) => boolean;
}

function isElementDisabled(element: Element | null | undefined): boolean {
  if (!element) return true;
  if (element.hasAttribute("disabled")) return true;
  if (element.getAttribute("aria-disabled") === "true") return true;
  return false;
}

export interface ElementRefRegistry<T extends Element> {
  elements: Map<string, T | null>;
  registerItem: (id: string) => (node: T | null) => void;
  prune: (validIds: readonly string[]) => void;
}

export function createElementRefRegistry<T extends Element>(): ElementRefRegistry<T> {
  const elements = new Map<string, T | null>();
  const callbacks = new Map<string, (node: T | null) => void>();

  return {
    elements,
    registerItem(id: string) {
      let callback = callbacks.get(id);
      if (!callback) {
        callback = (node: T | null) => {
          if (node) {
            elements.set(id, node);
          } else {
            elements.delete(id);
          }
        };
        callbacks.set(id, callback);
      }
      return callback;
    },
    prune(validIds: readonly string[]) {
      const keep = new Set(validIds);
      for (const id of callbacks.keys()) {
        if (!keep.has(id)) {
          callbacks.delete(id);
        }
      }
      for (const id of elements.keys()) {
        if (!keep.has(id)) {
          elements.delete(id);
        }
      }
    },
  };
}

export function useRovingFocus<T extends HTMLElement | SVGElement = HTMLElement | SVGElement>({
  items,
  preferredId = null,
  orientation = "both",
  loop = true,
  disabledIds,
  isDisabled,
}: UseRovingFocusOptions) {
  const [activeId, setActiveId] = useState<string | null>(preferredId ?? items[0] ?? null);
  const registryRef = useRef<ElementRefRegistry<T> | null>(null);
  if (registryRef.current === null) {
    registryRef.current = createElementRefRegistry<T>();
  }
  const elementsRef = registryRef.current.elements;

  const disabledSet = useMemo<ReadonlySet<string> | null>(() => {
    if (!disabledIds) return null;
    return Array.isArray(disabledIds) ? new Set(disabledIds) : (disabledIds as ReadonlySet<string>);
  }, [disabledIds]);

  const isItemDisabled = useCallback(
    (id: string): boolean => {
      if (disabledSet?.has(id)) return true;
      if (isDisabled?.(id)) return true;
      return false;
    },
    [disabledSet, isDisabled],
  );

  const resolvedActiveId = useMemo(() => {
    if (activeId && items.includes(activeId) && !isItemDisabled(activeId)) return activeId;
    if (preferredId && items.includes(preferredId) && !isItemDisabled(preferredId)) return preferredId;
    for (const id of items) {
      if (!isItemDisabled(id)) return id;
    }
    return null;
  }, [activeId, items, preferredId, isItemDisabled]);

  useEffect(() => {
    registryRef.current?.prune(items);
  }, [items]);

  const registerItem = useCallback((id: string) => registryRef.current!.registerItem(id), []);

  const focusItem = useCallback((id: string) => {
    if (isItemDisabled(id)) return false;
    setActiveId(id);
    const el = elementsRef.get(id);
    if (el && !isElementDisabled(el)) {
      el.focus();
      return true;
    }
    return false;
  }, [elementsRef, isItemDisabled]);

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
        if (isItemDisabled(candidateId)) continue;
        const candidateEl = elementsRef.get(candidateId);
        if (!isElementDisabled(candidateEl)) return candidateId;
      }
      return null;
    },
    [items, loop, elementsRef, isItemDisabled],
  );

  const findBoundaryEnabled = useCallback(
    (fromEnd: boolean): string | null => {
      const ordered = fromEnd ? [...items].reverse() : items;
      for (const candidateId of ordered) {
        if (isItemDisabled(candidateId)) continue;
        const candidateEl = elementsRef.get(candidateId);
        if (!isElementDisabled(candidateEl)) return candidateId;
      }
      return null;
    },
    [items, elementsRef, isItemDisabled],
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
