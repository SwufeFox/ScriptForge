import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { createLiveOutput } from "../src/features/workspace/live-output";
import { blankWorkspaceFormValues } from "../src/features/workspace/form";
import { recordChange } from "../src/features/workspace/revisions";
import type { Snapshot } from "../src/features/workspace/storage";
import {
  createEntityPreviewIndex,
  getEntityLabel,
  getIndexedEntityLabel,
} from "../src/lib/screenplay-helpers";
import {
  createDebouncedDraftSession,
  createDraftController,
  DRAFT_DEBOUNCE_MS,
  selectLiveBeatEdit,
  selectLiveTitleEdit,
} from "../src/lib/use-debounced-draft";
import { createElementRefRegistry } from "../src/lib/use-roving-focus";
import type { ScreenplayDocument, ScreenplayEntity } from "../src/types/screenplay";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function makeSampleDocument(): ScreenplayDocument {
  return {
    version: "1.0",
    source: {
      title: "雾港回声",
      language: "zh-CN",
      chapter_count: 1,
      chapters: [{ index: 1, title: "第一章" }],
    },
    adaptation: {
      style: "电影剧本",
    },
    entities: [
      { id: "loc_harbor", type: "location", name: "雾港码头", properties: {} },
      { id: "char_lin", type: "character", name: "林舟", properties: {} },
      { id: "loc_unnamed", type: "location", name: "", properties: {} },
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
          { type: "action", content: "远处传来汽笛声。" },
        ],
      },
      {
        id: "scene_002",
        title: "旧仓库",
        source_chapters: [1],
        slugline: { interior_exterior: "INT", location_id: "loc_unnamed", time: "NIGHT" },
        summary: null,
        objective: null,
        beats: [{ type: "action", content: "铁门缓缓打开。" }],
      },
    ],
  };
}

function makeSnapshot(doc: ScreenplayDocument): Snapshot {
  return {
    draft: blankWorkspaceFormValues,
    document: doc,
    original: doc,
    rawEdit: null,
    chapter: 1,
    scene: doc.scenes[0]?.id ?? null,
    reading: false,
    conversation: [],
    revisions: [],
    undo: null,
  };
}

describe("ScriptStudio performance optimizations", () => {
  describe("Leaf live-edit subscription isolation", () => {
    it("notifies only the targeted beat selector during streaming edits while sibling beats and scene title remain stable", () => {
      const live = createLiveOutput();
      const doc = makeSampleDocument();

      // Track simulated useSyncExternalStore snapshots for scene title and 3 beats
      const renderCounts = {
        sceneTitle: 0,
        beat0: 0,
        beat1: 0,
        beat2: 0,
        otherSceneBeat1: 0,
      };
      const snapshots = {
        sceneTitle: selectLiveTitleEdit(live, "scene_001"),
        beat0: selectLiveBeatEdit(live, "scene_001", 0),
        beat1: selectLiveBeatEdit(live, "scene_001", 1),
        beat2: selectLiveBeatEdit(live, "scene_001", 2),
        otherSceneBeat1: selectLiveBeatEdit(live, "scene_002", 1),
      };

      const unsubscribe = live.subscribe(() => {
        const nextSceneTitle = selectLiveTitleEdit(live, "scene_001");
        if (!Object.is(snapshots.sceneTitle, nextSceneTitle)) {
          snapshots.sceneTitle = nextSceneTitle;
          renderCounts.sceneTitle++;
        }

        const nextBeat0 = selectLiveBeatEdit(live, "scene_001", 0);
        if (!Object.is(snapshots.beat0, nextBeat0)) {
          snapshots.beat0 = nextBeat0;
          renderCounts.beat0++;
        }

        const nextBeat1 = selectLiveBeatEdit(live, "scene_001", 1);
        if (!Object.is(snapshots.beat1, nextBeat1)) {
          snapshots.beat1 = nextBeat1;
          renderCounts.beat1++;
        }

        const nextBeat2 = selectLiveBeatEdit(live, "scene_001", 2);
        if (!Object.is(snapshots.beat2, nextBeat2)) {
          snapshots.beat2 = nextBeat2;
          renderCounts.beat2++;
        }

        const nextOtherSceneBeat1 = selectLiveBeatEdit(live, "scene_002", 1);
        if (!Object.is(snapshots.otherSceneBeat1, nextOtherSceneBeat1)) {
          snapshots.otherSceneBeat1 = nextOtherSceneBeat1;
          renderCounts.otherSceneBeat1++;
        }
      });

      live.start(
        { kind: "beat", id: "scene_001", beat: 1, label: "对白 2 · 初入雾港" },
        doc,
        true,
      );

      live.push({
        type: "patch",
        id: "call_1",
        patch: { component: "edit", field: "beat", objectId: "scene_001", text: "谁在" },
      });
      assert.equal(snapshots.beat1, "谁在");

      live.push({
        type: "patch",
        id: "call_1",
        patch: { component: "edit", field: "beat", objectId: "scene_001", text: "谁在那里？" },
      });
      assert.equal(snapshots.beat1, "谁在那里？");

      // Only the targeted beat (beat1) should have re-rendered; all siblings and title stay at 0
      assert.equal(renderCounts.beat1, 2);
      assert.equal(renderCounts.sceneTitle, 0);
      assert.equal(renderCounts.beat0, 0);
      assert.equal(renderCounts.beat2, 0);
      assert.equal(renderCounts.otherSceneBeat1, 0);

      live.complete("call_1");
      assert.equal(snapshots.beat1, undefined);
      assert.equal(renderCounts.beat1, 3);
      assert.equal(renderCounts.sceneTitle, 0);
      assert.equal(renderCounts.beat0, 0);
      assert.equal(renderCounts.beat2, 0);

      unsubscribe();
      live.clear();
    });

    it("isolates live scene title edits to the matching SceneTitleInput selector", () => {
      const live = createLiveOutput();
      const doc = makeSampleDocument();

      live.start(
        { kind: "scene", id: "scene_001", label: "场景 · 初入雾港" },
        doc,
        true,
      );
      live.push({
        type: "patch",
        id: "call_title",
        patch: { component: "edit", field: "title", objectId: "scene_001", text: "夜探雾港" },
      });

      assert.equal(selectLiveTitleEdit(live, "scene_001"), "夜探雾港");
      assert.equal(selectLiveTitleEdit(live, "scene_002"), undefined);
      assert.equal(selectLiveBeatEdit(live, "scene_001", 0), undefined);

      live.clear();
    });

    it("removes top-level live.getEdit subscription and getEntityLabel scans from script-studio.tsx", () => {
      const source = fs.readFileSync(
        path.join(repoRoot, "src/components/script-studio.tsx"),
        "utf8",
      );

      assert.doesNotMatch(
        source,
        /useSyncExternalStore\(\s*live\.subscribe\s*,\s*live\.getEdit/,
        "ScriptStudio must not subscribe to live.getEdit at top level",
      );
      assert.doesNotMatch(
        source,
        /\bgetEntityLabel\b/,
        "ScriptStudio must use O(1) getIndexedEntityLabel instead of O(N) getEntityLabel",
      );
      assert.match(source, /getIndexedEntityLabel\(/);
      assert.match(source, /const BeatActionsToolbar = memo\(/);
      assert.match(source, /const SceneRail = memo\(/);
      assert.match(source, /const BeatRow = memo\(/);
      assert.match(source, /const SceneTitleInput = memo\(/);
    });
  });

  describe("O(1) indexed entity label lookups", () => {
    it("matches getEntityLabel behavior across present, unnamed, missing, and null IDs", () => {
      const entities: ScreenplayEntity[] = [
        { id: "loc_1", type: "location", name: "雾港码头", properties: {} },
        { id: "loc_empty", type: "location", name: "", properties: {} },
        { id: "char_1", type: "character", name: "林舟", properties: {} },
      ];
      const index = createEntityPreviewIndex(entities);

      for (const id of ["loc_1", "loc_empty", "char_1", "missing_id", null, undefined, ""]) {
        assert.equal(
          getIndexedEntityLabel(index.entitiesById, id),
          getEntityLabel(entities, id),
        );
      }
    });
  });

  describe("useRovingFocus ref callback stability", () => {
    it("returns the exact same callback reference for the same id and manages element refs", () => {
      const registry = createElementRefRegistry<Element>();

      const firstDirectEdit = registry.registerItem("direct-edit");
      const firstEdit = registry.registerItem("edit");
      const secondDirectEdit = registry.registerItem("direct-edit");
      const secondEdit = registry.registerItem("edit");

      assert.strictEqual(firstDirectEdit, secondDirectEdit);
      assert.strictEqual(firstEdit, secondEdit);
      assert.notStrictEqual(firstDirectEdit, firstEdit);

      const mockElement = {} as Element;
      firstEdit(mockElement);
      assert.strictEqual(registry.elements.get("edit"), mockElement);

      firstEdit(null);
      assert.equal(registry.elements.has("edit"), false);

      // Pruning removes stale IDs while keeping active IDs' callback references intact
      registry.registerItem("stale-id");
      registry.prune(["direct-edit", "edit"]);
      assert.strictEqual(registry.registerItem("edit"), firstEdit);
      assert.notStrictEqual(registry.registerItem("stale-id"), firstEdit);
    });
  });

  describe("Debounced structured drafts and flush/cancel lifecycle", () => {
    it("coalesces 20 rapid keystrokes into a single debounced commit after 250ms", async () => {
      let committed = "初始";
      const commits: string[] = [];
      const pendingSnapshots: Array<string | null> = [];

      const session = createDebouncedDraftSession({
        getCommittedValue: () => committed,
        onCommit: (next) => {
          committed = next;
          commits.push(next);
        },
        onPendingChange: (pending) => {
          pendingSnapshots.push(pending);
        },
        delayMs: DRAFT_DEBOUNCE_MS,
      });

      let current = committed;
      for (let i = 1; i <= 20; i++) {
        current += String.fromCharCode(96 + i);
        session.setValue(current);
      }

      // Immediately after 20 keystrokes: zero commits, latest value buffered locally
      assert.equal(commits.length, 0);
      assert.equal(session.hasPending(), true);
      assert.equal(session.getPending(), current);
      assert.equal(pendingSnapshots.at(-1), current);

      await new Promise((resolve) => setTimeout(resolve, DRAFT_DEBOUNCE_MS + 60));

      assert.deepEqual(commits, [current]);
      assert.equal(session.hasPending(), false);
      assert.equal(pendingSnapshots.at(-1), null);
      session.dispose();
    });

    it("flushes synchronously on blur/Escape/navigation/export/submit/pagehide without double-committing", async () => {
      const controller = createDraftController();
      let title = "旧标题";
      let content = "旧内容";
      const titleCommits: string[] = [];
      const contentCommits: string[] = [];

      const titleSession = createDebouncedDraftSession({
        getCommittedValue: () => title,
        onCommit: (next) => {
          title = next;
          titleCommits.push(next);
        },
        delayMs: DRAFT_DEBOUNCE_MS,
      });
      const contentSession = createDebouncedDraftSession({
        getCommittedValue: () => content,
        onCommit: (next) => {
          content = next;
          contentCommits.push(next);
        },
        delayMs: DRAFT_DEBOUNCE_MS,
      });

      const unregTitle = controller.register({
        flush: () => titleSession.flush(),
        cancel: () => titleSession.cancel(),
      });
      const unregContent = controller.register({
        flush: () => contentSession.flush(),
        cancel: () => contentSession.cancel(),
      });

      titleSession.setValue("新标题");
      contentSession.setValue("新内容");
      assert.equal(titleCommits.length, 0);
      assert.equal(contentCommits.length, 0);

      // Synchronous flush (e.g. scene switch, tab switch, export, submit, pagehide)
      controller.flushAll();
      assert.deepEqual(titleCommits, ["新标题"]);
      assert.deepEqual(contentCommits, ["新内容"]);

      // Wait past debounce window to ensure no duplicate commit fires
      await new Promise((resolve) => setTimeout(resolve, DRAFT_DEBOUNCE_MS + 60));
      assert.deepEqual(titleCommits, ["新标题"]);
      assert.deepEqual(contentCommits, ["新内容"]);

      unregTitle();
      unregContent();
      titleSession.dispose();
      contentSession.dispose();
    });

    it("cancels pending drafts on undo/replace without committing", async () => {
      const controller = createDraftController();
      let committed = "原内容";
      const commits: string[] = [];

      const session = createDebouncedDraftSession({
        getCommittedValue: () => committed,
        onCommit: (next) => {
          committed = next;
          commits.push(next);
        },
        delayMs: DRAFT_DEBOUNCE_MS,
      });

      const unregister = controller.register({
        flush: () => session.flush(),
        cancel: () => session.cancel(),
      });

      session.setValue("尚未提交的修改");
      assert.equal(session.hasPending(), true);

      controller.cancelAll();
      assert.equal(session.hasPending(), false);
      assert.equal(commits.length, 0);

      await new Promise((resolve) => setTimeout(resolve, DRAFT_DEBOUNCE_MS + 60));
      assert.equal(commits.length, 0);
      assert.equal(committed, "原内容");

      unregister();
      session.dispose();
    });

    it("preserves continuous-typing revision coalescing in recordChange when debounced chunks commit within 1200ms", () => {
      const doc0 = makeSampleDocument();
      const doc1: ScreenplayDocument = {
        ...doc0,
        scenes: doc0.scenes.map((scene) =>
          scene.id === "scene_001" ? { ...scene, title: "初入雾港（一）" } : scene,
        ),
      };
      const doc2: ScreenplayDocument = {
        ...doc1,
        scenes: doc1.scenes.map((scene) =>
          scene.id === "scene_001" ? { ...scene, title: "初入雾港（一）夜" } : scene,
        ),
      };

      const snap0 = makeSnapshot(doc0);
      const snap1 = recordChange(
        snap0,
        { ...snap0, document: doc1 },
        { author: "user", title: "编辑场景", time: 1000 },
      );
      const snap2 = recordChange(
        snap1,
        { ...snap1, document: doc2 },
        { author: "user", title: "编辑场景", time: 1000 + DRAFT_DEBOUNCE_MS },
      );

      assert.equal(snap1.revisions.length, 1);
      assert.equal(snap2.revisions.length, 1);
      assert.equal(snap2.revisions[0].changes[0].before, "初入雾港");
      assert.equal(snap2.revisions[0].changes[0].after, "初入雾港（一）夜");
    });
  });
});
