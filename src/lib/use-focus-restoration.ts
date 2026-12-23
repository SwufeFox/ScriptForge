import { useCallback, useEffect, useRef, useState } from "react";
import type { RefObject } from "react";

export type FocusableElement = HTMLElement | SVGElement;

export type FocusTarget =
  | string
  | RefObject<FocusableElement | null>
  | (() => FocusableElement | null | undefined);

export interface UseFocusRestorationOptions {
  /**
   * Optional custom resolver for string target IDs (for example `roving.focusItem`).
   * Return `true` when focus was successfully moved to the target.
   */
  resolveId?: (id: string) => boolean;
}

export interface QueueFocusRestoreOptions {
  /**
   * Number of animation frames to wait after React commits before focusing.
   * Useful when an overlay or AlertDialog closes asynchronously.
   */
  deferFrames?: number;
  /**
   * Per-call override for resolving string target IDs.
   */
  resolveId?: (id: string) => boolean;
}

interface PendingFocusRequest {
  targets: readonly (FocusTarget | null | undefined)[];
  deferFrames: number;
  resolveId?: (id: string) => boolean;
}

function isElementFocusable(element: FocusableElement | null | undefined): element is FocusableElement {
  if (!element || !element.isConnected) return false;
  if (element.hasAttribute("disabled")) return false;
  if (element.getAttribute("aria-disabled") === "true") return false;
  if (element instanceof HTMLElement && element.hidden) return false;
  return true;
}

/**
 * Computes an ordered list of surviving focus target IDs after one or more items
 * are removed from an ordered roving collection.
 *
 * The first ID in `removedIds` acts as the anchor index: surviving items after
 * the anchor are preferred in forward order, followed by surviving items before
 * the anchor in reverse order (nearest adjacent surviving item first).
 */
export function getSurvivingFocusCandidates(
  items: readonly string[],
  removedIds: readonly string[] | Set<string>,
): string[] {
  const removedList = Array.isArray(removedIds) ? removedIds : Array.from(removedIds);
  if (removedList.length === 0 || items.length === 0) return [...items];

  const removedSet = removedIds instanceof Set ? removedIds : new Set(removedList);
  const anchorIndex = items.indexOf(removedList[0]);

  if (anchorIndex === -1) {
    return items.filter((id) => !removedSet.has(id));
  }

  const after: string[] = [];
  for (let i = anchorIndex + 1; i < items.length; i++) {
    if (!removedSet.has(items[i])) after.push(items[i]);
  }

  const before: string[] = [];
  for (let i = anchorIndex - 1; i >= 0; i--) {
    if (!removedSet.has(items[i])) before.push(items[i]);
  }

  return [...after, ...before];
}

export function useFocusRestoration(options: UseFocusRestorationOptions = {}) {
  const targetsRef = useRef<Map<string, FocusableElement | null>>(new Map());
  const pendingRef = useRef<PendingFocusRequest | null>(null);
  const resolveIdRef = useRef(options.resolveId);
  resolveIdRef.current = options.resolveId;

  const [requestVersion, setRequestVersion] = useState(0);

  const registerTarget = useCallback(
    (id: string) => (node: FocusableElement | null) => {
      if (node) {
        targetsRef.current.set(id, node);
      } else {
        targetsRef.current.delete(id);
      }
    },
    [],
  );

  const queueRestore = useCallback(
    (
      targets: readonly (FocusTarget | null | undefined)[],
      queueOptions: QueueFocusRestoreOptions = {},
    ) => {
      pendingRef.current = {
        targets,
        deferFrames: queueOptions.deferFrames ?? 0,
        resolveId: queueOptions.resolveId,
      };
      setRequestVersion((version) => version + 1);
    },
    [],
  );

  const cancelRestore = useCallback(() => {
    pendingRef.current = null;
  }, []);

  useEffect(() => {
    const request = pendingRef.current;
    if (!request) return;

    let cancelled = false;
    let frameId = 0;

    const applyFocus = () => {
      if (cancelled || pendingRef.current !== request) return;
      pendingRef.current = null;

      const resolver = request.resolveId ?? resolveIdRef.current;
      for (const candidate of request.targets) {
        if (!candidate) continue;

        if (typeof candidate === "string") {
          if (resolver?.(candidate)) {
            return;
          }
          const registered = targetsRef.current.get(candidate);
          if (isElementFocusable(registered)) {
            registered.focus();
            return;
          }
          continue;
        }

        const element = typeof candidate === "function" ? candidate() : candidate.current;
        if (isElementFocusable(element)) {
          element.focus();
          return;
        }
      }
    };

    const schedule = (remainingFrames: number) => {
      if (remainingFrames <= 0) {
        applyFocus();
        return;
      }
      frameId = window.requestAnimationFrame(() => {
        schedule(remainingFrames - 1);
      });
    };

    schedule(request.deferFrames);

    return () => {
      cancelled = true;
      if (frameId) {
        window.cancelAnimationFrame(frameId);
      }
    };
  }, [requestVersion]);

  return {
    registerTarget,
    queueRestore,
    cancelRestore,
  };
}
