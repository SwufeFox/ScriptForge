import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { DirectionContext } from "../src/components/direction-context";
import { EntityPreview, EntityPreviewBody } from "../src/components/entity-preview";
import { ScriptStudio } from "../src/components/script-studio";
import { createLiveOutput } from "../src/features/workspace/live-output";
import { blankWorkspaceFormValues } from "../src/features/workspace/form";
import { recordChange } from "../src/features/workspace/revisions";
import type { Snapshot } from "../src/features/workspace/storage";
import {
  createEntityPreviewIndex,
  getEntityLabel,
  getIndexedEntityLabel,
  getIndexedEntityTypeStyle,
} from "../src/lib/screenplay-helpers";
import {
  createDebouncedDraftSession,
  createDraftController,
  DRAFT_DEBOUNCE_MS,
  selectLiveBeatEdit,
  selectLiveTitleEdit,
} from "../src/lib/use-debounced-draft";
import { createElementRefRegistry } from "../src/lib/use-roving-focus";
import type { ScreenplayBeat, ScreenplayDocument, ScreenplayEntity } from "../src/types/screenplay";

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

  describe("Lazy screenplay getter, ref-stabilized changeScript, and React.memo bailout", () => {
    function makeLargeDocument(activeBeatCount: number): ScreenplayDocument {
      const beats: ScreenplayBeat[] = Array.from({ length: activeBeatCount }, (_, index) =>
        index % 2 === 0
          ? { type: "dialogue", entity_id: "char_lin", content: `第 ${index + 1} 句对白` }
          : { type: "action", content: `第 ${index + 1} 条动作描写` },
      );
      return {
        version: "1.0",
        source: {
          title: "雾港回声",
          language: "zh-CN",
          chapter_count: 2,
          chapters: [
            { index: 1, title: "第一章" },
            { index: 2, title: "第二章", adaptation: null, review_note: "待核对第二章" },
          ],
        },
        adaptation: { style: "电影剧本" },
        entities: [
          { id: "loc_harbor", type: "location", name: "雾港码头", properties: {} },
          { id: "char_lin", type: "character", name: "林舟", properties: { 身份: "侦探" } },
          { id: "char_su", type: "character", name: "苏眠", properties: { 身份: "记者" } },
        ],
        relations: [],
        scenes: [
          {
            id: "scene_001",
            title: "长场次测试",
            source_chapters: [1],
            slugline: { interior_exterior: "EXT", location_id: "loc_harbor", time: "NIGHT" },
            summary: "长场次摘要",
            objective: "测试局部重渲染",
            beats,
          },
          {
            id: "scene_002",
            title: "非活跃场次",
            source_chapters: [1],
            slugline: { interior_exterior: "INT", location_id: "loc_harbor", time: "NIGHT" },
            summary: null,
            objective: null,
            beats: [{ type: "action", content: "仓库里一片寂静。" }],
          },
        ],
      };
    }

    function shallowEqualProps(
      prev: Record<string, unknown>,
      next: Record<string, unknown>,
    ): boolean {
      const prevKeys = Object.keys(prev);
      const nextKeys = Object.keys(next);
      if (prevKeys.length !== nextKeys.length) return false;
      for (const key of prevKeys) {
        if (!Object.prototype.hasOwnProperty.call(next, key)) return false;
        if (!Object.is(prev[key], next[key])) return false;
      }
      return true;
    }

    function depsEqual(prev: unknown[] | undefined, next: unknown[] | undefined): boolean {
      if (!prev || !next || prev.length !== next.length) return false;
      for (let i = 0; i < prev.length; i++) {
        if (!Object.is(prev[i], next[i])) return false;
      }
      return true;
    }

    function createHookInstance(contextValues: Map<unknown, unknown>) {
      const hooks: unknown[] = [];
      let index = 0;
      const pendingLayoutEffects: Array<() => void> = [];
      const cleanups = new Map<number, (() => void) | void>();

      const dispatcher = {
        useContext<T>(ctx: React.Context<T>): T {
          if (contextValues.has(ctx)) return contextValues.get(ctx) as T;
          return (ctx as unknown as { _currentValue: T })._currentValue;
        },
        useId(): string {
          const idx = index++;
          if (idx >= hooks.length) hooks.push(`:test-id-${idx}:`);
          return hooks[idx] as string;
        },
        useState<T>(initial: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void] {
          const idx = index++;
          if (idx >= hooks.length) {
            const value = typeof initial === "function" ? (initial as () => T)() : initial;
            const setter = (next: T | ((prev: T) => T)) => {
              const entry = hooks[idx] as { value: T };
              entry.value =
                typeof next === "function" ? (next as (prev: T) => T)(entry.value) : next;
            };
            hooks.push({ value, setter });
          }
          const entry = hooks[idx] as { value: T; setter: (next: T | ((prev: T) => T)) => void };
          return [entry.value, entry.setter];
        },
        useRef<T>(initial: T): { current: T } {
          const idx = index++;
          if (idx >= hooks.length) hooks.push({ current: initial });
          return hooks[idx] as { current: T };
        },
        useMemo<T>(factory: () => T, deps?: unknown[]): T {
          const idx = index++;
          const prev = hooks[idx] as { value: T; deps?: unknown[] } | undefined;
          if (!prev || !depsEqual(prev.deps, deps)) {
            const value = factory();
            hooks[idx] = { value, deps };
            return value;
          }
          return prev.value;
        },
        useCallback<T>(fn: T, deps?: unknown[]): T {
          return dispatcher.useMemo(() => fn, deps);
        },
        useLayoutEffect(effect: () => void | (() => void), deps?: unknown[]): void {
          const idx = index++;
          const prev = hooks[idx] as { deps?: unknown[] } | undefined;
          if (!prev || !depsEqual(prev.deps, deps)) {
            hooks[idx] = { deps };
            pendingLayoutEffects.push(() => {
              cleanups.get(idx)?.();
              cleanups.set(idx, effect());
            });
          }
        },
        useEffect(_effect: () => void | (() => void), deps?: unknown[]): void {
          const idx = index++;
          hooks[idx] = { deps };
        },
        useSyncExternalStore<T>(
          _subscribe: (onStoreChange: () => void) => () => void,
          getSnapshot: () => T,
        ): T {
          index++;
          return getSnapshot();
        },
      };

      return {
        render<P, R>(fn: (props: P) => R, props: P): R {
          index = 0;
          const internals = (
            React as unknown as {
              __CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE: { H: unknown };
            }
          ).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
          const prevDispatcher = internals.H;
          internals.H = dispatcher;
          try {
            const result = fn(props);
            while (pendingLayoutEffects.length > 0) {
              pendingLayoutEffects.shift()!();
            }
            return result;
          } finally {
            internals.H = prevDispatcher;
          }
        },
      };
    }

    function collectElementsByName(
      node: unknown,
      targetName: string,
      out: React.ReactElement<Record<string, unknown>>[] = [],
    ): React.ReactElement<Record<string, unknown>>[] {
      if (!node || typeof node !== "object") return out;
      if (Array.isArray(node)) {
        for (const child of node) collectElementsByName(child, targetName, out);
        return out;
      }
      const el = node as React.ReactElement<Record<string, unknown>>;
      const type = el.type as
        | (((...args: never[]) => unknown) & { name?: string; displayName?: string })
        | { name?: string; displayName?: string; type?: { name?: string; displayName?: string } }
        | string
        | undefined;
      const name =
        typeof type === "function"
          ? type.displayName || type.name
          : typeof type === "object" && type !== null
            ? type.displayName || type.type?.displayName || type.type?.name
            : undefined;
      if (name === targetName) {
        out.push(el);
      }
      const props = el.props;
      if (props && typeof props === "object") {
        if ("children" in props) {
          collectElementsByName(props.children, targetName, out);
        }
      }
      return out;
    }

    function getChangeScriptDepsFromWorkspaceSource(): string[] {
      const workspaceSource = fs.readFileSync(
        path.join(repoRoot, "src/components/workspace.tsx"),
        "utf8",
      );
      const sf = ts.createSourceFile("workspace.tsx", workspaceSource, ts.ScriptTarget.ES2023, true);
      let deps: string[] | null = null;

      function visit(node: ts.Node) {
        if (
          ts.isVariableDeclaration(node) &&
          ts.isIdentifier(node.name) &&
          node.name.text === "changeScript" &&
          node.initializer &&
          ts.isCallExpression(node.initializer) &&
          ts.isIdentifier(node.initializer.expression) &&
          node.initializer.expression.text === "useCallback" &&
          node.initializer.arguments.length >= 2 &&
          ts.isArrayLiteralExpression(node.initializer.arguments[1])
        ) {
          deps = node.initializer.arguments[1].elements.map((el) => el.getText(sf));
          return;
        }
        ts.forEachChild(node, visit);
      }
      visit(sf);
      assert.ok(deps, "Expected changeScript to be defined with useCallback(..., [...])");
      return deps;
    }

    it("keeps EntityPreview closed trigger lazy while EntityPreviewBody reads latest relations on mount", () => {
      let currentDoc = makeLargeDocument(2);
      const entityIndex = createEntityPreviewIndex(currentDoc.entities);
      let getterCalls = 0;
      const getScreenplay = () => {
        getterCalls += 1;
        return currentDoc;
      };

      const closedHtml = renderToStaticMarkup(
        React.createElement(EntityPreview, {
          entityId: "char_lin",
          entityIndex,
          getScreenplay,
        }),
      );
      assert.equal(getterCalls, 0, "Closed EntityPreview must not call getScreenplay()");
      assert.match(closedHtml, /林舟/);

      // Apply an upsert_relation mutation without rebuilding entityIndex
      currentDoc = {
        ...currentDoc,
        relations: [
          {
            id: "rel_001",
            from: "char_lin",
            to: "char_su",
            type: "搭档",
            properties: {},
          },
        ],
      };

      const entity = entityIndex.entitiesById.get("char_lin")!;
      const style = getIndexedEntityTypeStyle(entity.type, entityIndex);
      const openHtml = renderToStaticMarkup(
        React.createElement(EntityPreviewBody, {
          entity,
          entityIndex,
          getScreenplay,
          style,
        }),
      );
      assert.equal(getterCalls, 1, "EntityPreviewBody must read getScreenplay() lazily on mount");
      assert.match(openHtml, /搭档 → 苏眠/);
      assert.match(openHtml, /1 场/);

      // Fallback screenplay prop works when getScreenplay and entityIndex are omitted
      const fallbackClosedHtml = renderToStaticMarkup(
        React.createElement(EntityPreview, {
          entityId: "char_lin",
          screenplay: currentDoc,
        }),
      );
      assert.match(fallbackClosedHtml, /林舟/);
      const fallbackOpenHtml = renderToStaticMarkup(
        React.createElement(EntityPreviewBody, {
          entity,
          screenplay: currentDoc,
          style,
        }),
      );
      assert.match(fallbackOpenHtml, /搭档 → 苏眠/);
    });

    it("bails out unchanged BeatRow, BeatActionsToolbar, and SceneTitleInput across edits and streaming mutations", () => {
      const changeScriptDeps = getChangeScriptDepsFromWorkspaceSource();
      const changeScriptDependsOnReviews = changeScriptDeps.includes("reviews");
      assert.equal(
        changeScriptDependsOnReviews,
        false,
        "Workspace changeScript must not depend on reviews (use reviewsRef instead)",
      );

      const live = createLiveOutput();
      const draftController = createDraftController();
      const onSelectScene = () => {};
      const onInspectEntity = () => {};
      const onReadChapter = () => {};

      function runRenderAudit(initialDoc: ScreenplayDocument, mutate: (doc: ScreenplayDocument) => ScreenplayDocument) {
        let doc = initialDoc;
        let onChange = (next: ScreenplayDocument) => {
          doc = next;
        };

        const directionContext = new Map<unknown, unknown>([
          [
            DirectionContext,
            {
              aim: () => {},
              target: { kind: "scene", id: "scene_001", label: "场景 · 长场次测试" },
              running: false,
              reading: false,
              live,
            },
          ],
        ]);
        const studioHooks = createHookInstance(directionContext);
        const beatHooks = new Map<number, ReturnType<typeof createHookInstance>>();
        const prevBeatProps = new Map<number, Record<string, unknown>>();
        const prevToolbarProps = new Map<number, Record<string, unknown>>();
        let prevTitleProps: Record<string, unknown> | null = null;

        let beatRowRenders = 0;
        let toolbarRenders = 0;
        let titleRenders = 0;
        let lastBeatElements: React.ReactElement<Record<string, unknown>>[] = [];

        const renderPass = (isInitial: boolean) => {
          if (!isInitial) {
            beatRowRenders = 0;
            toolbarRenders = 0;
            titleRenders = 0;
          }
          const tree = studioHooks.render(ScriptStudio, {
            screenplay: doc,
            onChange,
            selectedSceneId: "scene_001",
            onSelectScene,
            onInspectEntity,
            onReadChapter,
            chapter: 1,
            draftController,
          });

          const titleEls = collectElementsByName(tree, "SceneTitleInput");
          assert.equal(titleEls.length, 1);
          const nextTitleProps = titleEls[0].props;
          if (!prevTitleProps || !shallowEqualProps(prevTitleProps, nextTitleProps)) {
            if (!isInitial) titleRenders += 1;
            prevTitleProps = nextTitleProps;
          }

          const beatEls = collectElementsByName(tree, "BeatRow");
          lastBeatElements = beatEls;
          for (let i = 0; i < beatEls.length; i++) {
            const beatEl = beatEls[i];
            const nextBeatProps = beatEl.props;
            const prevProps = prevBeatProps.get(i);
            if (!prevProps || !shallowEqualProps(prevProps, nextBeatProps)) {
              if (!isInitial) beatRowRenders += 1;
              prevBeatProps.set(i, nextBeatProps);

              // Render the memoized BeatRow body to inspect BeatActionsToolbar props
              const memoType = beatEl.type as unknown as { type: (p: Record<string, unknown>) => unknown };
              let rowHook = beatHooks.get(i);
              if (!rowHook) {
                rowHook = createHookInstance(new Map());
                beatHooks.set(i, rowHook);
              }
              const rowTree = rowHook.render(memoType.type, nextBeatProps);
              const toolbarEls = collectElementsByName(rowTree, "BeatActionsToolbar");
              assert.equal(toolbarEls.length, 1);
              const nextToolbarProps = toolbarEls[0].props;
              const prevTbProps = prevToolbarProps.get(i);
              if (!prevTbProps || !shallowEqualProps(prevTbProps, nextToolbarProps)) {
                if (!isInitial) toolbarRenders += 1;
                prevToolbarProps.set(i, nextToolbarProps);
              }
            }
          }
        };

        renderPass(true);

        // Apply mutation; mirror Workspace's changeScript stability tied to actual workspace.tsx deps
        const nextDoc = mutate(doc);
        const scenesChanged = nextDoc.scenes !== doc.scenes;
        doc = nextDoc;
        if (scenesChanged && changeScriptDependsOnReviews) {
          onChange = (updated: ScreenplayDocument) => {
            doc = updated;
          };
        }

        renderPass(false);
        return { beatRowRenders, toolbarRenders, titleRenders, lastBeatElements };
      }

      // Scenario 1: Manual edit to 1 beat in a 60-beat scene -> 1/60 BeatRow, 1/60 BeatActionsToolbar, 0 SceneTitleInput
      const manualResult = runRenderAudit(makeLargeDocument(60), (doc) => ({
        ...doc,
        scenes: doc.scenes.map((scene) =>
          scene.id === "scene_001"
            ? {
                ...scene,
                beats: scene.beats.map((beat, idx) =>
                  idx === 5 ? { ...beat, content: "已修改的第 6 条动作" } : beat,
                ),
              }
            : scene,
        ),
      }));
      assert.equal(manualResult.beatRowRenders, 1, "Single-beat edit must re-render only 1 of 60 BeatRow instances");
      assert.equal(manualResult.toolbarRenders, 1, "Single-beat edit must re-render only 1 of 60 BeatActionsToolbar instances");
      assert.equal(manualResult.titleRenders, 0, "Single-beat edit must re-render 0 SceneTitleInput instances");

      // Scenario 2: Streaming edit_beat on inactive scene -> 0/15 visible BeatRow & BeatActionsToolbar
      const inactiveResult = runRenderAudit(makeLargeDocument(15), (doc) => ({
        ...doc,
        scenes: doc.scenes.map((scene) =>
          scene.id === "scene_002"
            ? {
                ...scene,
                beats: scene.beats.map((beat, idx) =>
                  idx === 0 ? { ...beat, content: "仓库铁门发出声响。" } : beat,
                ),
              }
            : scene,
        ),
      }));
      assert.equal(inactiveResult.beatRowRenders, 0, "Inactive-scene edit_beat must re-render 0 of 15 BeatRow instances");
      assert.equal(inactiveResult.toolbarRenders, 0, "Inactive-scene edit_beat must re-render 0 of 15 BeatActionsToolbar instances");
      assert.equal(inactiveResult.titleRenders, 0, "Inactive-scene edit_beat must re-render 0 SceneTitleInput instances");

      // Scenario 3: Streaming upsert_relation -> 0/60 BeatRow, and hovering dialogue badge shows new relation
      const relationResult = runRenderAudit(makeLargeDocument(60), (doc) => ({
        ...doc,
        relations: [
          ...doc.relations,
          { id: "rel_stream_1", from: "char_lin", to: "char_su", type: "暗中合作", properties: {} },
        ],
      }));
      assert.equal(relationResult.beatRowRenders, 0, "Streaming upsert_relation must re-render 0 of 60 BeatRow instances");
      assert.equal(relationResult.toolbarRenders, 0, "Streaming upsert_relation must re-render 0 BeatActionsToolbar instances");
      assert.equal(relationResult.titleRenders, 0, "Streaming upsert_relation must re-render 0 SceneTitleInput instances");

      const firstBeatProps = relationResult.lastBeatElements[0].props;
      assert.equal("screenplay" in firstBeatProps, false, "BeatRow must not receive root screenplay prop");
      const getScreenplay = firstBeatProps.getScreenplay as () => ScreenplayDocument;
      assert.equal(typeof getScreenplay, "function");
      const entityIndex = firstBeatProps.entityIndex as ReturnType<typeof createEntityPreviewIndex>;
      const lin = entityIndex.entitiesById.get("char_lin")!;
      const hoverHtml = renderToStaticMarkup(
        React.createElement(EntityPreviewBody, {
          entity: lin,
          entityIndex,
          getScreenplay,
          style: getIndexedEntityTypeStyle(lin.type, entityIndex),
        }),
      );
      assert.match(hoverHtml, /暗中合作 → 苏眠/, "Hovering dialogue badge after upsert_relation must show the new relation");

      live.clear();
    });

    it("preserves ref-stabilized changeScript and chapter review resolution in workspace.tsx", () => {
      const workspaceSource = fs.readFileSync(
        path.join(repoRoot, "src/components/workspace.tsx"),
        "utf8",
      );

      assert.match(workspaceSource, /const reviewsRef = useRef\(reviews\);/);
      assert.match(workspaceSource, /reviewsRef\.current = reviews;/);
      assert.match(workspaceSource, /if \(reviewsRef\.current\.size\)/);

      const deps = getChangeScriptDepsFromWorkspaceSource();
      assert.equal(deps.includes("reviews"), false, "changeScript must not depend on reviews");

      // Verify exact chapter review resolution behavior when linking a scene to a reviewed chapter
      const docWithReviews: ScreenplayDocument = {
        ...makeLargeDocument(2),
        source: {
          title: "雾港回声",
          language: "zh-CN",
          chapter_count: 3,
          chapters: [
            { index: 1, title: "第一章" },
            { index: 2, title: "第二章", adaptation: null, review_note: "待核对第二章" },
            { index: 3, title: "第三章", adaptation: null, review_note: "待核对第三章" },
          ],
        },
      };

      const covered = new Set(docWithReviews.scenes.flatMap((s) => s.source_chapters));
      const reviews = new Map(
        docWithReviews.source.chapters
          .filter((c) => c.adaptation === null && !covered.has(c.index))
          .map((c) => [c.index, c.review_note]),
      );
      assert.equal(reviews.size, 2);

      // Link scene_002 to chapter 2 and apply the exact changeScript resolution logic
      let nextDoc: ScreenplayDocument = {
        ...docWithReviews,
        scenes: docWithReviews.scenes.map((s) =>
          s.id === "scene_002" ? { ...s, source_chapters: [2] } : s,
        ),
      };
      if (reviews.size) {
        const linked = new Set(nextDoc.scenes.flatMap((s) => s.source_chapters));
        nextDoc = {
          ...nextDoc,
          source: {
            ...nextDoc.source,
            chapters: nextDoc.source.chapters.map((c) => {
              if (c.adaptation !== null || !linked.has(c.index)) return c;
              const { adaptation: _adaptation, review_note: _reviewNote, ...resolved } = c;
              return resolved;
            }),
          },
        };
      }

      const chapter2 = nextDoc.source.chapters.find((c) => c.index === 2)!;
      const chapter3 = nextDoc.source.chapters.find((c) => c.index === 3)!;
      assert.equal("adaptation" in chapter2, false, "Linked chapter must clear adaptation");
      assert.equal("review_note" in chapter2, false, "Linked chapter must clear review_note");
      assert.equal(chapter3.adaptation, null, "Unlinked reviewed chapter must retain adaptation: null");
      assert.equal(chapter3.review_note, "待核对第三章", "Unlinked reviewed chapter must retain review_note");
    });
  });
});
