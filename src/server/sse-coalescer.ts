import type { AgentStreamEvent, BeatPreview, ComponentPatch, ScenePreview } from "../types/api";

export interface SseCoalescerOptions {
  /** Maximum time (ms) a buffered event waits before flushing. Defaults to 50 ms. */
  flushIntervalMs?: number;
  /** Maximum merged updates for a single target before flushing. Defaults to 8. */
  maxBatchPerTarget?: number;
  /** Maximum total buffered updates across all targets before flushing. Defaults to 32. */
  maxPendingUpdates?: number;
}

export interface SseCoalescer {
  push(event: AgentStreamEvent): void;
  flush(): void;
  cancel(): void;
}

type CoalescableEvent = Extract<AgentStreamEvent, { type: "answer" | "patch" }>;

interface BufferedEntry {
  event: CoalescableEvent;
  count: number;
}

const DEFAULT_FLUSH_INTERVAL_MS = 50;
const DEFAULT_MAX_BATCH_PER_TARGET = 8;
const DEFAULT_MAX_PENDING_UPDATES = 32;
const ANSWER_KEY = "answer";

function patchTargetKey(id: string, patch: ComponentPatch): string {
  switch (patch.component) {
    case "activity":
      return `patch:${id}:activity`;
    case "scene":
      return `patch:${id}:scene:${patch.index}`;
    case "beat":
      return `patch:${id}:beat:${patch.scene}:${patch.index}`;
    case "edit":
      return `patch:${id}:edit:${patch.field}:${patch.objectId === undefined ? "\0" : patch.objectId}`;
  }
}

function mergeFields<T extends ScenePreview | BeatPreview>(
  existing: T,
  existingAppend: true | undefined,
  incoming: T,
  incomingAppend: true | undefined,
): { fields: T; append?: true } | null {
  const existingRecord = existing as Record<string, unknown>;
  const incomingRecord = incoming as Record<string, unknown>;

  if (existingAppend && !incomingAppend) {
    return null;
  }

  if (!existingAppend && !incomingAppend) {
    const merged: Record<string, unknown> = { ...existingRecord };
    for (const [key, value] of Object.entries(incomingRecord)) {
      if (value !== undefined) merged[key] = value;
    }
    return { fields: merged as T };
  }

  if (!existingAppend && incomingAppend) {
    const merged: Record<string, unknown> = { ...existingRecord };
    for (const [key, value] of Object.entries(incomingRecord)) {
      if (value === undefined) continue;
      if (!(key in existingRecord) || existingRecord[key] === undefined) {
        return null;
      }
      const prev = existingRecord[key];
      if (typeof value === "string") {
        if (typeof prev !== "string") return null;
        merged[key] = prev + value;
      } else {
        merged[key] = value;
      }
    }
    return { fields: merged as T };
  }

  // Both existingAppend and incomingAppend are true.
  const merged: Record<string, unknown> = { ...existingRecord };
  for (const [key, value] of Object.entries(incomingRecord)) {
    if (value === undefined) continue;
    const prev = existingRecord[key];
    if (typeof value === "string" && typeof prev === "string") {
      merged[key] = prev + value;
    } else {
      merged[key] = value;
    }
  }
  return { fields: merged as T, append: true };
}

function mergePatch(existing: ComponentPatch, incoming: ComponentPatch): ComponentPatch | null {
  if (existing.component !== incoming.component) return null;

  switch (existing.component) {
    case "activity": {
      const inc = incoming as Extract<ComponentPatch, { component: "activity" }>;
      if (existing.append && !inc.append) return null;
      if (!existing.append && !inc.append) {
        return { component: "activity", description: inc.description };
      }
      if (!existing.append && inc.append) {
        return { component: "activity", description: existing.description + inc.description };
      }
      return { component: "activity", description: existing.description + inc.description, append: true };
    }
    case "edit": {
      const inc = incoming as Extract<ComponentPatch, { component: "edit" }>;
      if (existing.field !== inc.field || existing.objectId !== inc.objectId) return null;
      if (existing.append && !inc.append) return null;
      const base = existing.objectId !== undefined
        ? { component: "edit" as const, field: existing.field, objectId: existing.objectId }
        : { component: "edit" as const, field: existing.field };
      if (!existing.append && !inc.append) {
        return { ...base, text: inc.text };
      }
      if (!existing.append && inc.append) {
        return { ...base, text: existing.text + inc.text };
      }
      return { ...base, text: existing.text + inc.text, append: true };
    }
    case "scene": {
      const inc = incoming as Extract<ComponentPatch, { component: "scene" }>;
      if (existing.index !== inc.index) return null;
      const merged = mergeFields(existing.fields, existing.append, inc.fields, inc.append);
      if (!merged) return null;
      return merged.append
        ? { component: "scene", index: existing.index, fields: merged.fields, append: true }
        : { component: "scene", index: existing.index, fields: merged.fields };
    }
    case "beat": {
      const inc = incoming as Extract<ComponentPatch, { component: "beat" }>;
      if (existing.scene !== inc.scene || existing.index !== inc.index) return null;
      const merged = mergeFields(existing.fields, existing.append, inc.fields, inc.append);
      if (!merged) return null;
      return merged.append
        ? { component: "beat", scene: existing.scene, index: existing.index, fields: merged.fields, append: true }
        : { component: "beat", scene: existing.scene, index: existing.index, fields: merged.fields };
    }
  }
}

export function createSseCoalescer(
  emit: (event: AgentStreamEvent) => void,
  options?: SseCoalescerOptions,
): SseCoalescer {
  const flushIntervalMs = Math.max(0, options?.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS);
  const maxBatchPerTarget = Math.max(1, Math.floor(options?.maxBatchPerTarget ?? DEFAULT_MAX_BATCH_PER_TARGET));
  const maxPendingUpdates = Math.max(1, Math.floor(options?.maxPendingUpdates ?? DEFAULT_MAX_PENDING_UPDATES));

  const pending = new Map<string, BufferedEntry>();
  let totalPendingUpdates = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let cancelled = false;

  function clearTimer() {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  }

  function scheduleTimer() {
    if (cancelled || timer !== undefined || pending.size === 0) return;
    timer = setTimeout(() => {
      timer = undefined;
      flush();
    }, flushIntervalMs);
  }

  function flush() {
    clearTimer();
    if (cancelled || pending.size === 0) return;
    const toEmit = Array.from(pending.values());
    pending.clear();
    totalPendingUpdates = 0;
    for (const entry of toEmit) {
      if (cancelled) break;
      emit(entry.event);
    }
  }

  function flushThrough(targetKey: string) {
    if (cancelled || !pending.has(targetKey)) return;
    const toEmit: BufferedEntry[] = [];
    for (const [key, entry] of pending) {
      pending.delete(key);
      totalPendingUpdates -= entry.count;
      toEmit.push(entry);
      if (key === targetKey) break;
    }
    if (pending.size === 0) {
      clearTimer();
    }
    for (const entry of toEmit) {
      if (cancelled) break;
      emit(entry.event);
    }
  }

  function push(event: AgentStreamEvent) {
    if (cancelled) return;

    if (event.type === "answer") {
      if (pending.size > 0 && !pending.has(ANSWER_KEY)) {
        flush();
      }
      const existing = pending.get(ANSWER_KEY);
      if (existing && existing.event.type === "answer") {
        existing.event = { type: "answer", delta: existing.event.delta + event.delta };
        existing.count += 1;
        totalPendingUpdates += 1;
        if (existing.count >= maxBatchPerTarget || totalPendingUpdates >= maxPendingUpdates) {
          flush();
        } else {
          scheduleTimer();
        }
        return;
      }

      pending.set(ANSWER_KEY, { event, count: 1 });
      totalPendingUpdates += 1;
      if (1 >= maxBatchPerTarget || totalPendingUpdates >= maxPendingUpdates) {
        flush();
      } else {
        scheduleTimer();
      }
      return;
    }

    if (event.type === "patch") {
      if (pending.has(ANSWER_KEY)) {
        flush();
      }

      const key = patchTargetKey(event.id, event.patch);
      const existing = pending.get(key);
      if (existing && existing.event.type === "patch") {
        const merged = mergePatch(existing.event.patch, event.patch);
        if (merged) {
          existing.event = { type: "patch", id: event.id, patch: merged };
          existing.count += 1;
          totalPendingUpdates += 1;
          if (totalPendingUpdates >= maxPendingUpdates) {
            flush();
          } else if (existing.count >= maxBatchPerTarget) {
            flushThrough(key);
          } else {
            scheduleTimer();
          }
          return;
        }
        // Append mode conflict: flush up to this target before queuing incoming patch.
        flushThrough(key);
      }

      pending.set(key, { event, count: 1 });
      totalPendingUpdates += 1;
      if (totalPendingUpdates >= maxPendingUpdates) {
        flush();
      } else if (1 >= maxBatchPerTarget) {
        flushThrough(key);
      } else {
        scheduleTimer();
      }
      return;
    }

    // Strict flush barrier for all non-coalescable lifecycle/state events.
    flush();
    if (!cancelled) {
      emit(event);
    }
  }

  function cancel() {
    cancelled = true;
    clearTimer();
    pending.clear();
    totalPendingUpdates = 0;
  }

  return { push, flush, cancel };
}
