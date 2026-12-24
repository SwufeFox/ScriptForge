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
  sameDraftMeta,
  saveWorkspace,
  toDraftMeta,
  type SaveStatus,
  type Snapshot,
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
    getLocalStorageItem(key) {
      return localStorageMap[key] ?? null;
    },
  };
  return { store, writes, backend };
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
