import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { LiveOutput } from "../features/workspace/live-output";

export const DRAFT_DEBOUNCE_MS = 250;

export interface DraftHandle {
  flush: () => void;
  cancel: () => void;
}

export interface DraftController {
  register: (handle: DraftHandle) => () => void;
  flushAll: () => void;
  cancelAll: () => void;
  size: () => number;
}

export function createDraftController(): DraftController {
  const handles = new Set<DraftHandle>();
  return {
    register(handle) {
      handles.add(handle);
      return () => {
        handles.delete(handle);
      };
    },
    flushAll() {
      for (const handle of [...handles]) {
        handle.flush();
      }
    },
    cancelAll() {
      for (const handle of [...handles]) {
        handle.cancel();
      }
    },
    size: () => handles.size,
  };
}

export interface DebouncedDraftSession {
  setValue: (next: string) => void;
  flush: () => boolean;
  cancel: () => boolean;
  hasPending: () => boolean;
  getPending: () => string | null;
  dispose: () => void;
}

export function createDebouncedDraftSession(options: {
  getCommittedValue: () => string;
  onCommit: (next: string) => void;
  onPendingChange?: (pending: string | null) => void;
  delayMs?: number;
}): DebouncedDraftSession {
  const delayMs = options.delayMs ?? DRAFT_DEBOUNCE_MS;
  let pending: string | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const clearTimer = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const flush = (): boolean => {
    clearTimer();
    const next = pending;
    if (next === null) return false;
    pending = null;
    options.onPendingChange?.(null);
    if (next !== options.getCommittedValue()) {
      options.onCommit(next);
      return true;
    }
    return false;
  };

  const cancel = (): boolean => {
    clearTimer();
    if (pending === null) return false;
    pending = null;
    options.onPendingChange?.(null);
    return true;
  };

  const setValue = (next: string) => {
    pending = next;
    options.onPendingChange?.(next);
    clearTimer();
    timer = setTimeout(() => {
      flush();
    }, delayMs);
  };

  const dispose = () => {
    clearTimer();
    pending = null;
  };

  return {
    setValue,
    flush,
    cancel,
    hasPending: () => pending !== null,
    getPending: () => pending,
    dispose,
  };
}

export interface UseDebouncedDraftOptions {
  delayMs?: number;
  controller?: DraftController;
}

export function useDebouncedDraft(
  value: string,
  onCommit: (next: string) => void,
  options: UseDebouncedDraftOptions = {},
) {
  const { delayMs = DRAFT_DEBOUNCE_MS, controller } = options;
  const [draft, setDraft] = useState<string | null>(null);
  const valueRef = useRef(value);
  const onCommitRef = useRef(onCommit);

  useLayoutEffect(() => {
    valueRef.current = value;
  }, [value]);

  useLayoutEffect(() => {
    onCommitRef.current = onCommit;
  }, [onCommit]);

  const sessionRef = useRef<DebouncedDraftSession | null>(null);
  if (sessionRef.current === null) {
    sessionRef.current = createDebouncedDraftSession({
      getCommittedValue: () => valueRef.current,
      onCommit: (next) => onCommitRef.current(next),
      onPendingChange: (pending) => setDraft(pending),
      delayMs,
    });
  }

  const flush = useCallback(() => {
    sessionRef.current?.flush();
  }, []);

  const cancel = useCallback(() => {
    sessionRef.current?.cancel();
  }, []);

  const onChange = useCallback((next: string) => {
    sessionRef.current?.setValue(next);
  }, []);

  useEffect(() => {
    if (!controller) return;
    return controller.register({ flush, cancel });
  }, [controller, flush, cancel]);

  useEffect(() => () => {
    sessionRef.current?.dispose();
  }, []);

  return {
    value: draft ?? value,
    onChange,
    flush,
    cancel,
  };
}

export function selectLiveTitleEdit(live: Pick<LiveOutput, "getEdit">, sceneId: string): string | undefined {
  const edit = live.getEdit();
  return edit?.field === "title" && edit.id === sceneId ? edit.text : undefined;
}

export function selectLiveBeatEdit(
  live: Pick<LiveOutput, "getEdit">,
  sceneId: string,
  beatIndex: number,
): string | undefined {
  const edit = live.getEdit();
  return edit?.field === "beat" && edit.id === sceneId && edit.beat === beatIndex ? edit.text : undefined;
}
