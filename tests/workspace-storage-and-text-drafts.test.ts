import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { blankWorkspaceFormValues, draftFromScript, type WorkspaceFormValues } from "../src/features/workspace/form";
import { recordChange } from "../src/features/workspace/revisions";
import {
  createWorkspaceSaver,
  readWorkspace,
  readWorkspaceWithBaseline,
  restoreDraftFromUndo,
  sameDraftMeta,
  saveWorkspace,
  toDraftMeta,
  type SaveStatus,
  type Snapshot,
  type UndoSnapshot,
  type WorkspaceStorageBackend,
} from "../src/features/workspace/storage";
import { screenplayToToml, tomlToScreenplay } from "../src/lib/formats";
import { getErrorMessage } from "../src/lib/format";
import {
  createDebouncedDraftSession,
  createDraftController,
  DRAFT_DEBOUNCE_MS,
} from "../src/lib/use-debounced-draft";
import type { ScreenplayDocument } from "../src/types/screenplay";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function makeSampleDocument(title = "雾港回声"): ScreenplayDocument {
  return {
    version: "1.0",
    source: {
      title,
      author: "林木",
      language: "zh-CN",
      chapter_count: 1,
      chapters: [{ index: 1, title: "第一章" }],
    },
    adaptation: {
      style: "电影剧本",
      audience: "全年龄",
      notes: ["保持悬疑氛围"],
    },
    entities: [
      { id: "loc_harbor", type: "location", name: "雾港码头", properties: {} },
      { id: "char_lin", type: "character", name: "林舟", properties: {} },
    ],
    relations: [],
    scenes: [
      {
        id: "scene_001",
        title: "初入雾港",
        source_chapters: [1],
        slugline: { interior_exterior: "EXT", location_id: "loc_harbor", time: "NIGHT" },
        summary: "林舟抵达码头",
        objective: "寻找线索",
        beats: [
          { type: "action", content: "雾气弥漫在码头上。" },
          { type: "dialogue", entity_id: "char_lin", content: "有人在吗？" },
        ],
      },
    ],
  };
}

function makeSnapshot(rawText: string, doc: ScreenplayDocument = makeSampleDocument()): Snapshot {
  return {
    draft: draftFromScript(doc, rawText),
    document: doc,
    original: doc,
    rawEdit: screenplayToToml(doc),
    chapter: 1,
    scene: doc.scenes[0]?.id ?? null,
    reading: false,
    conversation: [],
    revisions: [],
    undo: null,
  };
}

function createMemoryBackend(
  initialEntries: Record<string, unknown> = {},
  localStorageMap: Record<string, string> = {},
) {
  const store = new Map<string, unknown>(Object.entries(initialEntries));
  const writes: Array<[string, unknown][]> = [];
  const deletes: string[] = [];
  const backend: WorkspaceStorageBackend = {
    async getMany(keys) {
      return keys.map(key => store.get(key));
    },
    async setMany(entries) {
      writes.push(entries);
      for (const [key, value] of entries) {
        store.set(key, value);
      }
    },
    async del(key) {
      deletes.push(key);
      store.delete(key);
    },
    getLocalStorageItem(key) {
      return localStorageMap[key] ?? null;
    },
  };
  return { store, writes, deletes, backend };
}

describe("Workspace split rawText storage", () => {
  it("writes draftMeta and rawText separately on initial save and skips rawText on metadata and TOML edits", async () => {
    const bigNovel = "第一章 雾港\n" + "雾气在码头蔓延，林舟缓步走近灯塔。".repeat(4000);
    const { store, writes, backend } = createMemoryBackend();

    const snap0 = makeSnapshot(bigNovel);
    await saveWorkspace(snap0, null, backend);

    assert.equal(writes.length, 1);
    const initialKeys = writes[0].map(([key]) => key);
    assert.ok(initialKeys.includes("draftMeta"));
    assert.ok(initialKeys.includes("rawText"));
    assert.ok(!initialKeys.includes("draft"));
    assert.deepEqual(store.get("draftMeta"), toDraftMeta(snap0.draft));
    assert.equal(store.get("rawText"), bigNovel);

    // 1. Metadata-only edit (e.g., settings drawer or agent metadata update)
    const docMeta = makeSampleDocument("雾港回声·修订");
    const snapMeta: Snapshot = {
      ...snap0,
      draft: { ...snap0.draft, title: "雾港回声·修订", style: "剧集剧本" },
      document: docMeta,
    };
    await saveWorkspace(snapMeta, snap0, backend);

    assert.equal(writes.length, 2);
    const metaKeys = writes[1].map(([key]) => key);
    assert.ok(metaKeys.includes("draftMeta"));
    assert.ok(metaKeys.includes("document"));
    assert.ok(!metaKeys.includes("rawText"), "metadata edit must not rewrite rawText");
    assert.ok(!metaKeys.includes("draft"));

    // 2. Body-only TOML edit (even if draft is a newly allocated object with identical metadata)
    const docToml: ScreenplayDocument = {
      ...docMeta,
      scenes: [{ ...docMeta.scenes[0], title: "夜探雾港" }],
    };
    const nextToml = screenplayToToml(docToml);
    const snapToml: Snapshot = {
      ...snapMeta,
      draft: { ...snapMeta.draft },
      document: docToml,
      rawEdit: nextToml,
    };
    await saveWorkspace(snapToml, snapMeta, backend);

    assert.equal(writes.length, 3);
    const tomlKeys = writes[2].map(([key]) => key);
    assert.ok(tomlKeys.includes("document"));
    assert.ok(tomlKeys.includes("rawEdit"));
    assert.ok(!tomlKeys.includes("rawText"), "TOML edit must not rewrite rawText");
    assert.ok(!tomlKeys.includes("draftMeta"), "body-only TOML edit must not rewrite draftMeta");

    // 3. Manuscript edit writes rawText without rewriting unchanged draftMeta
    const updatedNovel = bigNovel + "\n第二章 潮声\n海风吹过。";
    const snapRaw: Snapshot = {
      ...snapToml,
      draft: { ...snapToml.draft, rawText: updatedNovel },
    };
    await saveWorkspace(snapRaw, snapToml, backend);

    assert.equal(writes.length, 4);
    const rawKeys = writes[3].map(([key]) => key);
    assert.deepEqual(rawKeys, ["rawText"]);
    assert.equal(store.get("rawText"), updatedNovel);
  });

  it("restores Snapshot.draft from split draftMeta/rawText, legacy IndexedDB draft, partial migration, and localStorage v5", async () => {
    const doc = makeSampleDocument("旧版作品");
    const novel = "第一章\n这是完整的小说正文。";
    const fullDraft: WorkspaceFormValues = draftFromScript(doc, novel);

    // Case 1: Split keys (draftMeta + rawText) take precedence over stale legacy draft
    const split = createMemoryBackend({
      draftMeta: toDraftMeta(fullDraft),
      rawText: novel,
      draft: { ...blankWorkspaceFormValues, title: "过期标题", rawText: "过期正文" },
      document: doc,
      original: doc,
      rawEdit: null,
      chapter: 1,
      scene: "scene_001",
      reading: false,
      conversation: [
        {
          request: "继续",
          scope: "整本",
          mode: "adapt",
          reply: "",
          actions: ["读取章节"],
          state: "running",
          sceneIds: [],
        },
      ],
      undo: undefined,
      revisions: undefined,
    });
    const restoredSplit = await readWorkspace(split.backend);
    assert.ok(restoredSplit);
    assert.deepEqual(restoredSplit.draft, fullDraft);
    assert.equal(restoredSplit.conversation[0].state, "stopped");
    assert.deepEqual(restoredSplit.conversation[0].actions, [{ desc: "读取章节", ok: true }]);
    assert.equal(restoredSplit.undo, null);
    assert.deepEqual(restoredSplit.revisions, []);

    // Case 2: Legacy IndexedDB "draft" record only
    const legacy = createMemoryBackend({
      draft: fullDraft,
      document: doc,
      original: doc,
      rawEdit: null,
      chapter: 1,
      scene: "scene_001",
      reading: true,
      conversation: [],
      undo: null,
      revisions: [],
    });
    const restoredLegacy = await readWorkspace(legacy.backend);
    assert.ok(restoredLegacy);
    assert.deepEqual(restoredLegacy.draft, fullDraft);
    assert.equal(restoredLegacy.reading, true);

    // Case 3: Partial migration (draftMeta written, rawText still only in legacy draft)
    const partial = createMemoryBackend({
      draftMeta: { ...toDraftMeta(fullDraft), title: "新标题" },
      draft: fullDraft,
      document: doc,
      original: doc,
      rawEdit: null,
      chapter: 1,
      scene: "scene_001",
      reading: false,
      conversation: [],
      undo: null,
      revisions: [],
    });
    const restoredPartial = await readWorkspace(partial.backend);
    assert.ok(restoredPartial);
    assert.equal(restoredPartial.draft.title, "新标题");
    assert.equal(restoredPartial.draft.rawText, novel);

    // Case 4: localStorage v5 fallback when IndexedDB has no draft keys
    const tomlText = screenplayToToml(doc);
    const v5 = createMemoryBackend(
      {},
      {
        "scriptforge:workspace:v5": JSON.stringify({
          draft: fullDraft,
          tomlText,
          originalToml: tomlText,
        }),
      },
    );
    const restoredV5 = await readWorkspace(v5.backend);
    assert.ok(restoredV5);
    assert.deepEqual(restoredV5.draft, fullDraft);
    assert.equal(restoredV5.document?.source.title, "旧版作品");
    assert.equal(restoredV5.rawEdit, tomlText);

    // Case 5: Empty storage returns null
    const empty = createMemoryBackend();
    assert.equal(await readWorkspace(empty.backend), null);
  });

  it("preserves SaveStatus transitions through createWorkspaceSaver without rewriting rawText on follow-up saves", async () => {
    const novel = "第一章\n" + "长篇小说内容。".repeat(2000);
    const { writes, backend } = createMemoryBackend();
    const statuses: SaveStatus[] = [];

    const saver = createWorkspaceSaver({
      write: (next, previous) => saveWorkspace(next, previous, backend),
      onStatus: (status) => statuses.push(status),
      idleDelayMs: 10,
    });

    const snap0 = makeSnapshot(novel);
    saver.schedule(snap0);
    await saver.flush();

    const snap1: Snapshot = {
      ...snap0,
      draft: { ...snap0.draft, title: "更新标题" },
    };
    saver.schedule(snap1);
    await saver.flush();
    saver.dispose();

    assert.deepEqual(statuses, ["idle", "saved", "idle", "saved"]);
    assert.equal(writes.length, 2);
    assert.ok(writes[0].some(([k]) => k === "rawText"));
    assert.deepEqual(writes[1].map(([k]) => k), ["draftMeta"]);
  });

  it("hydrates saver on clean split-key load with 0 writes and 0 deletes, and writes only changed keys on follow-up edits", async () => {
    const novel = "第一章 雾港\n" + "雾气在码头蔓延，林舟缓步走近灯塔。".repeat(2000);
    const { store, writes, deletes, backend } = createMemoryBackend();
    const snap0 = makeSnapshot(novel);
    await saveWorkspace(snap0, null, backend);
    writes.length = 0;
    deletes.length = 0;

    const loaded = await readWorkspaceWithBaseline(backend);
    assert.ok(loaded);
    assert.strictEqual(loaded.baseline, loaded.snapshot);

    const statuses: SaveStatus[] = [];
    const saver = createWorkspaceSaver({
      write: (next, previous) => saveWorkspace(next, previous, backend),
      onStatus: (status) => statuses.push(status),
      idleDelayMs: 10,
    });

    // Mount path: hydrate baseline, then autosave effect schedules loaded snapshot
    if (loaded.baseline) saver.hydrate(loaded.baseline);
    assert.equal(saver.hasSaved(), true);
    saver.schedule(loaded.snapshot, { streaming: false });
    await saver.flush();

    assert.equal(writes.length, 0, "clean split-key load must perform 0 setMany calls");
    assert.equal(deletes.length, 0, "clean split-key load must perform 0 del calls");
    assert.deepEqual(statuses, ["saved"]);

    // Subsequent metadata edit writes only changed keys
    const edited: Snapshot = {
      ...loaded.snapshot,
      draft: { ...loaded.snapshot.draft, title: "雾港回声·新标题" },
    };
    saver.schedule(edited, { streaming: false });
    await saver.flush();
    saver.dispose();

    assert.equal(writes.length, 1);
    assert.equal(deletes.length, 0);
    assert.deepEqual(writes[0].map(([k]) => k), ["draftMeta"]);
    assert.equal((store.get("draftMeta") as { title: string }).title, "雾港回声·新标题");
    assert.deepEqual(statuses, ["saved", "idle", "saved"]);
  });

  it("persists legacy draft migration, localStorage v5 migration, and split-key running turn recovery on mount", async () => {
    const doc = makeSampleDocument("迁移测试");
    const novel = "第一章\n" + "正文内容。".repeat(500);
    const fullDraft = draftFromScript(doc, novel);

    // 1. Legacy IndexedDB "draft" record -> baseline is null -> full split-key write + del("draft")
    const legacy = createMemoryBackend({
      draft: fullDraft,
      document: doc,
      original: doc,
      rawEdit: null,
      chapter: 1,
      scene: "scene_001",
      reading: false,
      conversation: [],
      undo: null,
      revisions: [],
    });
    const loadedLegacy = await readWorkspaceWithBaseline(legacy.backend);
    assert.ok(loadedLegacy);
    assert.equal(loadedLegacy.baseline, null);
    const legacySaver = createWorkspaceSaver({
      write: (next, previous) => saveWorkspace(next, previous, legacy.backend),
      idleDelayMs: 10,
    });
    legacySaver.schedule(loadedLegacy.snapshot);
    await legacySaver.flush();
    legacySaver.dispose();

    assert.equal(legacy.writes.length, 1);
    assert.deepEqual(legacy.deletes, ["draft"]);
    assert.equal(legacy.store.has("draft"), false);
    assert.equal(legacy.store.get("rawText"), novel);

    // 2. localStorage v5 record -> baseline is null -> persists into IndexedDB
    const tomlText = screenplayToToml(doc);
    const v5 = createMemoryBackend(
      {},
      {
        "scriptforge:workspace:v5": JSON.stringify({
          draft: fullDraft,
          tomlText,
          originalToml: tomlText,
        }),
      },
    );
    const loadedV5 = await readWorkspaceWithBaseline(v5.backend);
    assert.ok(loadedV5);
    assert.equal(loadedV5.baseline, null);
    const v5Saver = createWorkspaceSaver({
      write: (next, previous) => saveWorkspace(next, previous, v5.backend),
      idleDelayMs: 10,
    });
    v5Saver.schedule(loadedV5.snapshot);
    await v5Saver.flush();
    v5Saver.dispose();

    assert.equal(v5.writes.length, 1);
    assert.equal(v5.store.get("rawText"), novel);
    assert.deepEqual(v5.store.get("draftMeta"), toDraftMeta(fullDraft));

    // 3. Split-key workspace with interrupted "running" turn -> writes ONLY conversation, 0 del calls
    const runningSplit = createMemoryBackend({
      draftMeta: toDraftMeta(fullDraft),
      rawText: novel,
      document: doc,
      original: doc,
      rawEdit: null,
      chapter: 1,
      scene: "scene_001",
      reading: false,
      conversation: [
        {
          request: "继续改编",
          scope: "整本",
          mode: "adapt",
          reply: "",
          actions: [{ desc: "读取章节", ok: true }],
          state: "running",
          sceneIds: [],
        },
      ],
      undo: null,
      revisions: [],
    });
    const loadedRunning = await readWorkspaceWithBaseline(runningSplit.backend);
    assert.ok(loadedRunning);
    assert.ok(loadedRunning.baseline !== null);
    assert.notStrictEqual(loadedRunning.baseline, loadedRunning.snapshot);
    assert.equal(loadedRunning.snapshot.conversation[0].state, "stopped");

    const runningSaver = createWorkspaceSaver({
      write: (next, previous) => saveWorkspace(next, previous, runningSplit.backend),
      idleDelayMs: 10,
    });
    runningSaver.hydrate(loadedRunning.baseline);
    runningSaver.schedule(loadedRunning.snapshot);
    await runningSaver.flush();
    runningSaver.dispose();

    assert.equal(runningSplit.writes.length, 1);
    assert.deepEqual(runningSplit.writes[0].map(([k]) => k), ["conversation"]);
    assert.equal(runningSplit.deletes.length, 0);
  });

  it("persists clearing back to initial after hydration because hasSaved() is true", async () => {
    const novel = "第一章\n需要被清空的作品正文。";
    const { store, writes, backend } = createMemoryBackend();
    const snap0 = makeSnapshot(novel);
    await saveWorkspace(snap0, null, backend);
    writes.length = 0;

    const loaded = await readWorkspaceWithBaseline(backend);
    assert.ok(loaded?.baseline);

    const initial: Snapshot = {
      draft: blankWorkspaceFormValues,
      document: null,
      original: null,
      rawEdit: null,
      chapter: 1,
      scene: null,
      reading: false,
      conversation: [],
      revisions: [],
      undo: null,
    };

    const saver = createWorkspaceSaver({
      write: (next, previous) => saveWorkspace(next, previous, backend),
      idleDelayMs: 10,
    });
    saver.hydrate(loaded.baseline);
    assert.equal(saver.hasSaved(), true);

    // Simulates workspace autosave guard: if (!ready || (data === initial && !saver.hasSaved())) return;
    const shouldSchedule = !(initial === initial && !saver.hasSaved());
    assert.equal(shouldSchedule, true);
    saver.schedule(initial);
    await saver.flush();
    saver.dispose();

    assert.equal(writes.length, 1);
    assert.equal(store.get("rawText"), "");
    assert.equal(store.get("document"), null);
    assert.deepEqual(store.get("draftMeta"), toDraftMeta(blankWorkspaceFormValues));
  });

  it("stores undo.draftMeta without rawText on metadata-only edits, restores metadata cleanly, and normalizes legacy undo.draft", async () => {
    const bigNovel = "第一章 雾港\n" + "雾气在码头蔓延，林舟缓步走近灯塔。".repeat(2000);
    const docBefore = makeSampleDocument("雾港回声");
    const docAfter = makeSampleDocument("雾港回声·导演剪辑版");
    const snapBefore = makeSnapshot(bigNovel, docBefore);
    const { store, writes, backend } = createMemoryBackend();
    await saveWorkspace(snapBefore, null, backend);
    writes.length = 0;

    // Metadata-only agent edit stores undo.draftMeta without rawText
    const undoMeta: UndoSnapshot = {
      document: snapBefore.document,
      original: snapBefore.original,
      rawEdit: snapBefore.rawEdit,
      draftMeta: toDraftMeta(snapBefore.draft),
      turn: 0,
    };
    const snapAfterMeta: Snapshot = {
      ...snapBefore,
      draft: draftFromScript(docAfter, bigNovel),
      document: docAfter,
      rawEdit: null,
      undo: undoMeta,
    };
    await saveWorkspace(snapAfterMeta, snapBefore, backend);

    assert.equal(writes.length, 1);
    const persistedUndo = store.get("undo") as UndoSnapshot;
    assert.deepEqual(persistedUndo.draftMeta, toDraftMeta(snapBefore.draft));
    assert.equal("rawText" in persistedUndo, false);
    assert.equal("draft" in persistedUndo, false);

    // Restoring metadata-only undo restores prior metadata while keeping current rawText
    const restoredMetaDraft = restoreDraftFromUndo(snapAfterMeta.draft, persistedUndo);
    assert.equal(restoredMetaDraft.title, "雾港回声");
    assert.equal(restoredMetaDraft.rawText, bigNovel);

    // Undo without draftMeta or rawText keeps draft object reference unchanged
    const undoNoDraft: UndoSnapshot = {
      document: snapBefore.document,
      original: snapBefore.original,
      rawEdit: snapBefore.rawEdit,
      turn: 1,
    };
    assert.strictEqual(restoreDraftFromUndo(snapAfterMeta.draft, undoNoDraft), snapAfterMeta.draft);

    // Source replacement undo restores rawText while keeping metadata
    const undoRaw: UndoSnapshot = {
      document: snapBefore.document,
      original: snapBefore.original,
      rawEdit: snapBefore.rawEdit,
      rawText: bigNovel,
      turn: 2,
    };
    const editedSourceDraft = { ...snapAfterMeta.draft, rawText: "第一章 雾港\n改写后的正文。" };
    const restoredRawDraft = restoreDraftFromUndo(editedSourceDraft, undoRaw);
    assert.equal(restoredRawDraft.rawText, bigNovel);
    assert.equal(restoredRawDraft.title, "雾港回声·导演剪辑版");

    // Legacy persisted undo.draft (same rawText) normalizes to draftMeta without rawText
    const legacyMetaUndoBackend = createMemoryBackend({
      draftMeta: toDraftMeta(snapAfterMeta.draft),
      rawText: bigNovel,
      document: docAfter,
      original: docBefore,
      rawEdit: null,
      chapter: 1,
      scene: "scene_001",
      reading: false,
      conversation: [],
      revisions: [],
      undo: {
        document: docBefore,
        original: docBefore,
        rawEdit: null,
        draft: snapBefore.draft,
        turn: 0,
      },
    });
    const normalizedMetaRead = await readWorkspace(legacyMetaUndoBackend.backend);
    assert.ok(normalizedMetaRead?.undo);
    assert.deepEqual(normalizedMetaRead.undo.draftMeta, toDraftMeta(snapBefore.draft));
    assert.equal(normalizedMetaRead.undo.rawText, undefined);
    assert.equal("draft" in normalizedMetaRead.undo, false);
    assert.deepEqual(restoreDraftFromUndo(normalizedMetaRead.draft, normalizedMetaRead.undo), snapBefore.draft);

    // Legacy persisted undo.draft (different rawText) preserves rawText for source-replacement undo
    const oldNovel = "第一章 雾港\n旧版本原文。";
    const legacyRawUndoBackend = createMemoryBackend({
      draftMeta: toDraftMeta(snapAfterMeta.draft),
      rawText: bigNovel,
      document: docAfter,
      original: docBefore,
      rawEdit: null,
      chapter: 1,
      scene: "scene_001",
      reading: false,
      conversation: [],
      revisions: [],
      undo: {
        document: docBefore,
        original: docBefore,
        rawEdit: null,
        draft: { ...snapBefore.draft, rawText: oldNovel },
        turn: 0,
      },
    });
    const normalizedRawRead = await readWorkspace(legacyRawUndoBackend.backend);
    assert.ok(normalizedRawRead?.undo);
    assert.deepEqual(normalizedRawRead.undo.draftMeta, toDraftMeta(snapBefore.draft));
    assert.equal(normalizedRawRead.undo.rawText, oldNovel);
    assert.equal("draft" in normalizedRawRead.undo, false);
    const restoredLegacyRaw = restoreDraftFromUndo(normalizedRawRead.draft, normalizedRawRead.undo);
    assert.equal(restoredLegacyRaw.title, "雾港回声");
    assert.equal(restoredLegacyRaw.rawText, oldNovel);

    // Verify agent.ts source assigns undo.draftMeta and undo.rawText without undo.draft
    const agentSource = fs.readFileSync(path.join(repoRoot, "src/features/workspace/agent.ts"), "utf8");
    assert.doesNotMatch(agentSource, /\bundo\.draft\b/);
    assert.match(agentSource, /\bundo\.draftMeta = toDraftMeta\(data\.draft\)/);
    assert.match(agentSource, /\bundo\.rawText = data\.draft\.rawText\b/);
  });
});

describe("Text-tab leaf draft isolation and root render avoidance", () => {
  it("isolates typing to leaf draft state and flushes synchronously on DraftController.flushAll() and pagehide", async () => {
    const controller = createDraftController();
    const doc = makeSampleDocument();
    const novel = "第一章\n" + "正文。".repeat(1000);
    let snapshot = makeSnapshot(novel, doc);
    let textError = "";
    let rootCommits = 0;

    const commitText = (value: string) => {
      rootCommits++;
      try {
        const parsed = tomlToScreenplay(value);
        const nextMetaDraft = draftFromScript(parsed, snapshot.draft.rawText);
        const nextDraft = sameDraftMeta(nextMetaDraft, snapshot.draft) ? snapshot.draft : nextMetaDraft;
        snapshot = recordChange(
          snapshot,
          { ...snapshot, document: parsed, draft: nextDraft, rawEdit: value, undo: null },
          { author: "user", title: "编辑剧本文本", time: Date.now() },
        );
        textError = "";
      } catch (error) {
        textError = getErrorMessage(error);
        snapshot = recordChange(
          snapshot,
          { ...snapshot, rawEdit: value, undo: null },
          { author: "user", title: "编辑剧本文本", time: Date.now() },
        );
      }
    };

    const leafValues: Array<string | null> = [];
    const session = createDebouncedDraftSession({
      getCommittedValue: () => snapshot.rawEdit ?? screenplayToToml(snapshot.document!),
      onCommit: commitText,
      onPendingChange: (pending) => leafValues.push(pending),
      delayMs: DRAFT_DEBOUNCE_MS,
    });
    const unregister = controller.register({
      flush: () => session.flush(),
      cancel: () => session.cancel(),
    });

    const originalDraftRef = snapshot.draft;
    const baseToml = snapshot.rawEdit!;
    const editedToml = baseToml.replace("初入雾港", "夜探雾港");

    // Simulate rapid typing in the text tab
    session.setValue(baseToml.replace("初入雾港", "夜"));
    session.setValue(baseToml.replace("初入雾港", "夜探"));
    session.setValue(editedToml);

    // Zero root commits while typing; leaf value reflects latest keystroke immediately (e.g. for CopyButton)
    assert.equal(rootCommits, 0);
    assert.equal(session.getPending(), editedToml);
    assert.equal(leafValues.at(-1), editedToml);

    // Simulate synchronous flush (e.g. tab switch, export, submit, settings save, or pagehide)
    controller.flushAll();
    assert.equal(rootCommits, 1);
    assert.equal(textError, "");
    assert.equal(snapshot.document?.scenes[0]?.title, "夜探雾港");
    assert.equal(snapshot.rawEdit, editedToml);
    assert.strictEqual(
      snapshot.draft,
      originalDraftRef,
      "body-only TOML edit must preserve Snapshot.draft reference equality",
    );

    // Wait past debounce window to ensure no duplicate commit fires
    await new Promise((resolve) => setTimeout(resolve, DRAFT_DEBOUNCE_MS + 40));
    assert.equal(rootCommits, 1);

    // Invalid TOML flush preserves last valid document and surfaces textError
    session.setValue("invalid = [toml");
    assert.equal(rootCommits, 1);
    controller.flushAll();
    assert.equal(rootCommits, 2);
    assert.ok(textError.length > 0);
    assert.equal(snapshot.document?.scenes[0]?.title, "夜探雾港");
    assert.equal(snapshot.rawEdit, "invalid = [toml");

    // Cancel discards pending text without committing (undo / replace / reset)
    session.setValue("discarded edit");
    controller.cancelAll();
    assert.equal(session.hasPending(), false);
    assert.equal(rootCommits, 2);

    unregister();
    session.dispose();
  });

  it("removes root pendingText from workspace.tsx, memoizes AgentPanel & TextTabEditor, and wraps Workspace derivations in useMemo", () => {
    const workspaceSource = fs.readFileSync(
      path.join(repoRoot, "src/components/workspace.tsx"),
      "utf8",
    );
    const resultPanelSource = fs.readFileSync(
      path.join(repoRoot, "src/components/result-panel.tsx"),
      "utf8",
    );
    const agentPanelSource = fs.readFileSync(
      path.join(repoRoot, "src/components/agent-panel.tsx"),
      "utf8",
    );

    assert.doesNotMatch(workspaceSource, /\bpendingText\b/, "Workspace must not hold root pendingText state");
    assert.match(workspaceSource, /sameDraftMeta\(/, "Workspace commitText must preserve draft reference when metadata is unchanged");
    assert.match(workspaceSource, /const unprocessed = useMemo\(/);
    assert.match(workspaceSource, /const linked = useMemo\(/);
    assert.match(workspaceSource, /const selected = useMemo\(/);

    assert.match(resultPanelSource, /const TextTabEditor = memo\(/);
    assert.match(resultPanelSource, /useDebouncedDraft\(/);
    assert.match(resultPanelSource, /CopyButton[^>]*value=\{draft\.value\}/);

    assert.match(agentPanelSource, /export const AgentPanel = memo\(/);
  });
});
