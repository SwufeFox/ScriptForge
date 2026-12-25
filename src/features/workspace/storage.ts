import { createStore, del, getMany, setMany } from "idb-keyval";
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

export interface UndoSnapshot {
  document: ScreenplayDocument | null;
  original: ScreenplayDocument | null;
  rawEdit: string | null;
  draftMeta?: DraftMeta;
  rawText?: string;
  turn: number;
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
  undo: UndoSnapshot | null;
}

export type DraftMeta = Omit<WorkspaceFormValues, "rawText">;

export function toDraftMeta(draft: WorkspaceFormValues): DraftMeta {
  return {
    title: draft.title,
    author: draft.author,
    style: draft.style,
    audience: draft.audience,
    notesText: draft.notesText,
  };
}

export function restoreDraftFromUndo(draft: WorkspaceFormValues, undo: UndoSnapshot): WorkspaceFormValues {
  if (undo.draftMeta === undefined && undo.rawText === undefined) return draft;
  return {
    ...draft,
    ...(undo.draftMeta ?? {}),
    ...(undo.rawText !== undefined ? { rawText: undo.rawText } : {}),
  };
}

export function sameDraftMeta(
  a: Pick<WorkspaceFormValues, keyof DraftMeta>,
  b: Pick<WorkspaceFormValues, keyof DraftMeta>,
): boolean {
  return (
    a.title === b.title &&
    a.author === b.author &&
    a.style === b.style &&
    a.audience === b.audience &&
    a.notesText === b.notesText
  );
}

export interface WorkspaceStorageBackend {
  getMany: (keys: string[]) => Promise<unknown[]>;
  setMany: (entries: [string, unknown][]) => Promise<void>;
  del?: (key: string) => Promise<void>;
  getLocalStorageItem?: (key: string) => string | null;
}

const store = createStore("scriptforge", "workspace");
const snapshotKeys: Exclude<keyof Snapshot, "draft">[] = [
  "document",
  "original",
  "rawEdit",
  "chapter",
  "scene",
  "reading",
  "conversation",
  "undo",
  "revisions",
];
const readKeys: string[] = ["draftMeta", "rawText", "draft", ...snapshotKeys];

const defaultBackend: WorkspaceStorageBackend = {
  getMany: (keys) => getMany(keys, store),
  setMany: (entries) => setMany(entries, store),
  del: (key) => del(key, store),
  getLocalStorageItem: (key) => (typeof localStorage !== "undefined" ? localStorage.getItem(key) : null),
};

export interface LoadedWorkspace {
  snapshot: Snapshot;
  baseline: Snapshot | null;
}

type PersistedUndo = UndoSnapshot & { draft?: Partial<WorkspaceFormValues> };

function normalizeUndo(
  rawUndo: PersistedUndo | null | undefined,
  currentRawText: string,
): { undo: UndoSnapshot | null; changed: boolean } {
  if (rawUndo == null) {
    return { undo: null, changed: rawUndo === undefined };
  }
  if (!Object.prototype.hasOwnProperty.call(rawUndo, "draft")) {
    return { undo: rawUndo, changed: false };
  }
  const { draft: legacyUndoDraft, ...rest } = rawUndo;
  if (legacyUndoDraft == null) {
    return { undo: rest, changed: true };
  }
  const draftMeta =
    rest.draftMeta ??
    toDraftMeta({
      ...blankWorkspaceFormValues,
      title: legacyUndoDraft.title ?? "",
      author: legacyUndoDraft.author ?? "",
      style: legacyUndoDraft.style ?? "",
      audience: legacyUndoDraft.audience ?? "",
      notesText: legacyUndoDraft.notesText ?? "",
      rawText: legacyUndoDraft.rawText ?? "",
    });
  const rawText =
    rest.rawText !== undefined
      ? rest.rawText
      : typeof legacyUndoDraft.rawText === "string" && legacyUndoDraft.rawText !== currentRawText
        ? legacyUndoDraft.rawText
        : undefined;
  return {
    undo: {
      ...rest,
      draftMeta,
      ...(rawText !== undefined ? { rawText } : {}),
    },
    changed: true,
  };
}

export async function readWorkspaceWithBaseline(
  backend: WorkspaceStorageBackend = defaultBackend,
): Promise<LoadedWorkspace | null> {
  const values = await backend.getMany(readKeys);
  const draftMeta = values[0] as Partial<DraftMeta> | undefined;
  const rawText = values[1] as string | undefined;
  const legacyDraft = values[2] as Partial<WorkspaceFormValues> | undefined;

  if (draftMeta != null || typeof rawText === "string" || legacyDraft != null) {
    const metaSource = draftMeta ?? legacyDraft;
    const draft: WorkspaceFormValues = {
      ...blankWorkspaceFormValues,
      title: metaSource?.title ?? "",
      author: metaSource?.author ?? "",
      style: metaSource?.style ?? "",
      audience: metaSource?.audience ?? "",
      notesText: metaSource?.notesText ?? "",
      rawText: typeof rawText === "string" ? rawText : (legacyDraft?.rawText ?? ""),
    };
    const saved = Object.fromEntries(
      snapshotKeys.map((key, i) => [key, values[i + 3]]),
    ) as unknown as Snapshot;
    saved.draft = draft;

    const rawConversation = saved.conversation as ConversationTurn[] | undefined;
    let conversationChanged = rawConversation === undefined;
    const normalizedConversation = (rawConversation ?? []).map((turn) => {
      const hasStringAction = turn.actions.some((action) => typeof action === "string");
      const isRunning = turn.state === "running";
      if (!hasStringAction && !isRunning) return turn;
      conversationChanged = true;
      return {
        ...turn,
        actions: hasStringAction
          ? turn.actions.map((action) => (typeof action === "string" ? { desc: action, ok: true } : action))
          : turn.actions,
        ...(isRunning ? { state: "stopped" as const, reply: "上次任务已中断，已写入的内容仍然保留。" } : {}),
      };
    });
    saved.conversation = conversationChanged ? normalizedConversation : rawConversation!;

    const rawUndo = saved.undo as PersistedUndo | null | undefined;
    const { undo: normalizedUndo, changed: undoChanged } = normalizeUndo(rawUndo, draft.rawText);
    saved.undo = normalizedUndo;

    const rawRevisions = saved.revisions as Revision[] | undefined;
    const revisionsChanged = rawRevisions === undefined;
    saved.revisions = rawRevisions ?? [];

    const isCleanSplitDraft = draftMeta != null && typeof rawText === "string" && legacyDraft == null;
    if (!isCleanSplitDraft) {
      return { snapshot: saved, baseline: null };
    }
    if (!conversationChanged && !undoChanged && !revisionsChanged) {
      return { snapshot: saved, baseline: saved };
    }
    const baseline: Snapshot = {
      ...saved,
      ...(conversationChanged ? { conversation: rawConversation as unknown as ConversationTurn[] } : {}),
      ...(undoChanged ? { undo: rawUndo as unknown as UndoSnapshot | null } : {}),
      ...(revisionsChanged ? { revisions: rawRevisions as unknown as Revision[] } : {}),
    };
    return { snapshot: saved, baseline };
  }

  const raw = backend.getLocalStorageItem
    ? backend.getLocalStorageItem("scriptforge:workspace:v5")
    : (typeof localStorage !== "undefined" ? localStorage.getItem("scriptforge:workspace:v5") : null);
  if (!raw) return null;
  const { draft, tomlText, originalToml } = JSON.parse(raw);
  const formats = tomlText || originalToml ? await import("../../lib/formats") : null;
  const doc = tomlText && formats ? formats.tomlToScreenplay(tomlText) : null;
  return {
    snapshot: {
      draft: { ...blankWorkspaceFormValues, ...draft, rawText: draft?.rawText ?? "" },
      document: doc, original: originalToml && formats ? formats.tomlToScreenplay(originalToml) : doc,
      rawEdit: tomlText || null, chapter: 1, scene: doc?.scenes[0]?.id ?? null, reading: false, conversation: [], undo: null, revisions: [],
    },
    baseline: null,
  };
}

export async function readWorkspace(backend: WorkspaceStorageBackend = defaultBackend): Promise<Snapshot | null> {
  const loaded = await readWorkspaceWithBaseline(backend);
  return loaded?.snapshot ?? null;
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
  hydrate(snapshot: Snapshot): void;
  schedule(snapshot: Snapshot, options?: { streaming?: boolean }): void;
  flush(): Promise<void>;
  dispose(): void;
}

// Chapter navigation, metadata edits, and TOML edits never rewrite unchanged rawText.
export async function saveWorkspace(
  next: Snapshot,
  previous: Snapshot | null,
  backend: WorkspaceStorageBackend = defaultBackend,
) {
  const changes: [string, unknown][] = [];
  if (previous === null || !sameDraftMeta(next.draft, previous.draft)) {
    changes.push(["draftMeta", toDraftMeta(next.draft)]);
  }
  if (previous === null || next.draft.rawText !== previous.draft.rawText) {
    changes.push(["rawText", next.draft.rawText]);
  }
  for (const key of snapshotKeys) {
    if (next[key] !== previous?.[key]) changes.push([key, next[key]]);
  }
  if (changes.length) {
    await backend.setMany(changes);
    if (previous === null && backend.del) {
      await backend.del("draft");
    }
  }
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
    hydrate(snapshot) {
      disposed = false;
      clearTimer();
      pending = null;
      flushRequested = false;
      lastSaved = snapshot;
      notify("saved");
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
