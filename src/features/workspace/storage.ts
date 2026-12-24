import { createStore, getMany, setMany } from "idb-keyval";
import type { Revision } from "../../types/api";
import type { ScreenplayDocument } from "../../types/screenplay";
import { blankWorkspaceFormValues, type WorkspaceFormValues } from "./form";

export interface AgentAction {
  desc: string;
  detail?: string;
  ok: boolean;
  count?: number;
}

export interface ConversationTurn {
  time?: number;
  request: string;
  scope: string;
  mode: "ask" | "edit" | "adapt" | "auto";
  reply: string;
  actions: AgentAction[];
  excerpt?: string;
  replacement?: string;
  state: "running" | "done" | "stopped" | "failed" | "reverted";
  sceneIds: string[];
}

export interface Snapshot {
  draft: WorkspaceFormValues;
  document: ScreenplayDocument | null;
  original: ScreenplayDocument | null;
  rawEdit: string | null;
  chapter: number;
  scene: string | null;
  reading: boolean;
  conversation: ConversationTurn[];
  revisions: Revision[];
  undo: { document: ScreenplayDocument | null; original: ScreenplayDocument | null; rawEdit: string | null; draft?: WorkspaceFormValues; turn: number } | null;
}

const store = createStore("scriptforge", "workspace");
const keys: (keyof Snapshot)[] = ["draft", "document", "original", "rawEdit", "chapter", "scene", "reading", "conversation", "undo", "revisions"];

export async function readWorkspace(): Promise<Snapshot | null> {
  const values = await getMany(keys, store);
  if (values[0]) {
    const saved = Object.fromEntries(keys.map((key, i) => [key, values[i]])) as unknown as Snapshot;
    saved.conversation = (saved.conversation ?? []).map(turn => ({
      ...turn,
      actions: turn.actions.map(action => typeof action === "string" ? { desc: action, ok: true } : action),
      ...(turn.state === "running" ? { state: "stopped" as const, reply: "上次任务已中断，已写入的内容仍然保留。" } : {}),
    }));
    saved.undo ??= null;
    saved.revisions ??= [];
    return saved;
  }
  const raw = localStorage.getItem("scriptforge:workspace:v5");
  if (!raw) return null;
  const { draft, tomlText, originalToml } = JSON.parse(raw);
  const formats = tomlText || originalToml ? await import("../../lib/formats") : null;
  const doc = tomlText && formats ? formats.tomlToScreenplay(tomlText) : null;
  return {
    draft: { ...blankWorkspaceFormValues, ...draft, rawText: draft?.rawText ?? "" },
    document: doc, original: originalToml && formats ? formats.tomlToScreenplay(originalToml) : doc,
    rawEdit: tomlText || null, chapter: 1, scene: doc?.scenes[0]?.id ?? null, reading: false, conversation: [], undo: null, revisions: [],
  };
}

export type SaveStatus = "idle" | "saved" | "failed";

export interface WorkspaceSaverOptions {
  write?: (next: Snapshot, previous: Snapshot | null) => Promise<void>;
  onStatus?: (status: SaveStatus) => void;
  idleDelayMs?: number;
  streamingIntervalMs?: number;
}

export interface WorkspaceSaver {
  hasSaved(): boolean;
  schedule(snapshot: Snapshot, options?: { streaming?: boolean }): void;
  flush(): Promise<void>;
  dispose(): void;
}

// Chapter navigation and streamed scenes never clone the entire novel again.
export async function saveWorkspace(next: Snapshot, previous: Snapshot | null) {
  const changes: [string, unknown][] = [];
  for (const key of keys) {
    if (next[key] !== previous?.[key]) changes.push([key, next[key]]);
  }
  if (changes.length) await setMany(changes, store);
}

export function createWorkspaceSaver(options: WorkspaceSaverOptions = {}): WorkspaceSaver {
  const write = options.write ?? saveWorkspace;
  const onStatus = options.onStatus;
  const idleDelayMs = options.idleDelayMs ?? 180;
  const streamingIntervalMs = options.streamingIntervalMs ?? 1000;

  let lastSaved: Snapshot | null = null;
  let pending: Snapshot | null = null;
  let pendingMode: "idle" | "streaming" = "idle";
  let inFlight: Promise<void> | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let timerMode: "idle" | "streaming" | null = null;
  let flushRequested = false;
  let disposed = false;

  function notify(status: SaveStatus) {
    if (!disposed) onStatus?.(status);
  }

  function clearTimer() {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
      timerMode = null;
    }
  }

  function startTimer(mode: "idle" | "streaming") {
    if (disposed) return;
    if (mode === "streaming" && timer !== null && timerMode === "streaming") return;
    clearTimer();
    timerMode = mode;
    timer = setTimeout(() => {
      timer = null;
      timerMode = null;
      if (inFlight) {
        flushRequested = true;
      } else {
        void drain();
      }
    }, mode === "streaming" ? streamingIntervalMs : idleDelayMs);
  }

  function drain(): Promise<void> {
    if (inFlight) return inFlight;
    if (!pending) return Promise.resolve();
    const loop = (async () => {
      try {
        while (pending) {
          const target = pending;
          pending = null;
          flushRequested = false;
          if (target === lastSaved) {
            if (!pending) notify("saved");
            continue;
          }
          try {
            await write(target, lastSaved);
            lastSaved = target;
            if (!pending) notify("saved");
          } catch {
            notify("failed");
          }
          if (pending && !flushRequested) {
            if (timer === null) startTimer(pendingMode);
            break;
          }
        }
      } finally {
        inFlight = null;
      }
    })();
    inFlight = loop;
    return loop;
  }

  return {
    hasSaved() {
      return lastSaved !== null;
    },
    schedule(snapshot, opts) {
      disposed = false;
      if (!inFlight && !pending && snapshot === lastSaved) return;
      pending = snapshot;
      pendingMode = opts?.streaming ? "streaming" : "idle";
      notify("idle");
      startTimer(pendingMode);
    },
    flush() {
      clearTimer();
      if (pending) flushRequested = true;
      return drain();
    },
    dispose() {
      disposed = true;
      clearTimer();
    },
  };
}
