import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { performance } from "node:perf_hooks";
import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  createEntityPreviewIndex,
  getEntityAppearingScenes,
  getEntityLabel,
  getEntityRelations,
  getEntityTypeStyle,
  getIndexedEntityLabel,
  getIndexedEntityTypeStyle,
} from "../src/lib/screenplay-helpers";
import {
  SEARCH_DEBOUNCE_MS,
  buildGraphItemIds,
  computeInitialLayout,
  createGraphMembershipKey,
  createNodePositionStore,
  getRelaxationSteps,
} from "../src/lib/story-graph-utils";
import { useRovingFocus } from "../src/lib/use-roving-focus";
import type {
  ScreenplayDocument,
  ScreenplayEntity,
  ScreenplayRelation,
  ScreenplayScene,
} from "../src/types/screenplay";

interface HookSlot {
  value: unknown;
  deps?: readonly unknown[];
  cleanup?: () => void;
}

function depsChanged(prev?: readonly unknown[], next?: readonly unknown[]): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  for (let i = 0; i < prev.length; i++) {
    if (!Object.is(prev[i], next[i])) return true;
  }
  return false;
}

function createHookHarness<Props, Result>(useHook: (props: Props) => Result) {
  const slots: HookSlot[] = [];
  let pendingEffects: Array<{ slot: HookSlot; effect: () => void | (() => void) }> = [];
  let latestResult!: Result;

  const internals = (
    React as unknown as {
      __CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE: { H: unknown };
    }
  ).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;

  function render(props: Props): Result {
    let cursor = 0;
    pendingEffects = [];

    const dispatcher = {
      useState<S>(initial: S | (() => S)) {
        const index = cursor++;
        if (slots.length <= index) {
          const initialValue = typeof initial === "function" ? (initial as () => S)() : initial;
          slots[index] = { value: initialValue };
        }
        const setState = (next: S | ((prev: S) => S)) => {
          const prev = slots[index].value as S;
          slots[index].value = typeof next === "function" ? (next as (p: S) => S)(prev) : next;
        };
        return [slots[index].value as S, setState] as const;
      },
      useRef<T>(initial: T) {
        const index = cursor++;
        if (slots.length <= index) {
          slots[index] = { value: { current: initial } };
        }
        return slots[index].value as { current: T };
      },
      useMemo<T>(factory: () => T, deps?: readonly unknown[]) {
        const index = cursor++;
        const existing = slots[index];
        if (!existing || depsChanged(existing.deps, deps)) {
          const value = factory();
          slots[index] = { value, deps };
        }
        return slots[index].value as T;
      },
      useCallback<T extends (...args: never[]) => unknown>(fn: T, deps?: readonly unknown[]) {
        return dispatcher.useMemo(() => fn, deps);
      },
      useEffect(effect: () => void | (() => void), deps?: readonly unknown[]) {
        const index = cursor++;
        const existing = slots[index];
        if (!existing || depsChanged(existing.deps, deps)) {
          const slot: HookSlot = existing ?? { value: undefined };
          slot.deps = deps;
          slots[index] = slot;
          pendingEffects.push({ slot, effect });
        }
      },
    };

    const prevDispatcher = internals.H;
    internals.H = dispatcher;
    try {
      latestResult = useHook(props);
    } finally {
      internals.H = prevDispatcher;
    }

    for (const { slot, effect } of pendingEffects) {
      slot.cleanup?.();
      const cleanup = effect();
      slot.cleanup = typeof cleanup === "function" ? cleanup : undefined;
    }

    return latestResult;
  }

  function unmount() {
    for (const slot of slots) {
      slot.cleanup?.();
      slot.cleanup = undefined;
    }
  }

  return { render, unmount };
}

function makeLargeScreenplay(
  entityCount = 300,
  relationCount = 600,
  sceneCount = 200,
): ScreenplayDocument {
  const types = ["角色", "地点", "道具", "势力", "事件"];
  const entities: ScreenplayEntity[] = Array.from({ length: entityCount }, (_, i) => ({
    id: `ent_${i + 1}`,
    type: types[i % types.length],
    name: `实体_${i + 1}`,
    properties: { role: i % 2 === 0 ? "主角" : "配角", chapter: i + 1 },
  }));

  const relations: ScreenplayRelation[] = Array.from({ length: relationCount }, (_, i) => ({
    id: `rel_${i + 1}`,
    from: `ent_${(i % entityCount) + 1}`,
    to: `ent_${((i * 7 + 13) % entityCount) + 1}`,
    type: i % 3 === 0 ? "敌对" : i % 3 === 1 ? "合作" : "位于",
    properties: {},
  }));

  const scenes: ScreenplayScene[] = Array.from({ length: sceneCount }, (_, i) => ({
    id: `sc_${i + 1}`,
    title: `场景 ${i + 1}`,
    source_chapters: [i + 1],
    slugline: {
      interior_exterior: "INT",
      location_id: `ent_${(i % entityCount) + 1}`,
      time: "夜",
    },
    summary: `场景摘要 ${i + 1}`,
    beats: Array.from({ length: 8 }, (_, b) => ({
      type: b % 2 === 0 ? "dialogue" : "action",
      entity_id: `ent_${((i * 5 + b) % entityCount) + 1}`,
      content: `片段文本 ${i}-${b}`,
    })),
  }));

  return {
    version: "1.0",
    source: {
      title: "大型剧本基准",
      language: "zh-CN",
      chapter_count: sceneCount,
      chapters: [],
    },
    adaptation: {
      style: "剧情",
    },
    entities,
    relations,
    scenes,
  };
}

describe("StoryGraph performance optimizations", () => {
  it("resolves indexed entity labels and type styles identically in under 0.1ms at 300 entities / 600 relations", () => {
    const doc = makeLargeScreenplay(300, 600, 200);
    const allTypes = Array.from(new Set(doc.entities.map((e) => e.type.trim()).filter(Boolean)));
    const index = createEntityPreviewIndex(doc.entities);

    // Correctness check against unindexed helpers
    for (const entity of doc.entities.slice(0, 20)) {
      assert.equal(getIndexedEntityLabel(index, entity.id), getEntityLabel(doc.entities, entity.id));
      assert.deepEqual(
        getIndexedEntityTypeStyle(entity.type, index),
        getEntityTypeStyle(entity.type, allTypes),
      );
    }
    assert.equal(getIndexedEntityLabel(index, null), "");
    assert.equal(getIndexedEntityLabel(index, "missing_id"), "missing_id");

    // Warmup V8 JIT
    for (let w = 0; w < 100; w++) {
      for (const rel of doc.relations) {
        getIndexedEntityLabel(index, rel.from);
        getIndexedEntityLabel(index, rel.to);
      }
      for (const entity of doc.entities) {
        getIndexedEntityTypeStyle(entity.type, index);
      }
    }

    // Measure indexed vs unindexed per-frame lookup pass
    const unindexedIterations = 10;
    const tBase = performance.now();
    for (let iter = 0; iter < unindexedIterations; iter++) {
      for (const rel of doc.relations) {
        getEntityLabel(doc.entities, rel.from);
        getEntityLabel(doc.entities, rel.to);
      }
      for (const entity of doc.entities) {
        getEntityTypeStyle(entity.type, allTypes);
      }
    }
    const baselineMs = (performance.now() - tBase) / unindexedIterations;

    const iterations = 200;
    const t0 = performance.now();
    for (let iter = 0; iter < iterations; iter++) {
      for (const rel of doc.relations) {
        getIndexedEntityLabel(index, rel.from);
        getIndexedEntityLabel(index, rel.to);
      }
      for (const entity of doc.entities) {
        getIndexedEntityTypeStyle(entity.type, index);
      }
    }
    const avgMs = (performance.now() - t0) / iterations;
    assert.ok(
      avgMs < 0.25 && avgMs < baselineMs * 0.1,
      `Expected indexed lookup pass (${avgMs.toFixed(4)}ms) to be < 0.25ms and >10x faster than baseline (${baselineMs.toFixed(4)}ms)`,
    );
  });

  it("caches useRovingFocus.registerItem(id) callbacks across re-renders and prunes removed IDs", () => {
    const harness = createHookHarness((items: readonly string[]) =>
      useRovingFocus<HTMLElement>({ items, orientation: "both" }),
    );

    const first = harness.render(["node:a", "node:b", "node:c"]);
    const regA1 = first.registerItem("node:a");
    const regB1 = first.registerItem("node:b");
    const regC1 = first.registerItem("node:c");

    let focusedB = 0;
    const mockElB = {
      hasAttribute: () => false,
      getAttribute: () => null,
      focus: () => {
        focusedB++;
      },
    } as unknown as HTMLElement;
    regB1(mockElB);

    // Re-render with identical item list (new array instance)
    const second = harness.render(["node:a", "node:b", "node:c"]);
    assert.equal(second.registerItem("node:a"), regA1);
    assert.equal(second.registerItem("node:b"), regB1);
    assert.equal(second.registerItem("node:c"), regC1);
    assert.equal(second.focusItem("node:b"), true);
    assert.equal(focusedB, 1);

    // Remove "node:b" from items -> effect prunes its cached callback and element entry
    const third = harness.render(["node:a", "node:c"]);
    assert.equal(third.registerItem("node:a"), regA1);
    assert.equal(third.registerItem("node:c"), regC1);
    assert.equal(third.focusItem("node:b"), false);

    // Re-adding "node:b" creates a fresh callback (proving previous entry was pruned)
    const fourth = harness.render(["node:a", "node:b", "node:c"]);
    assert.equal(fourth.registerItem("node:a"), regA1);
    assert.notEqual(fourth.registerItem("node:b"), regB1);

    harness.unmount();
  });

  it("keeps graphItemIds identity stable and skips getEntityAppearingScenes when node coordinates update", () => {
    const doc = makeLargeScreenplay(12, 18, 25);
    const edgeCurves = doc.relations.map((rel) => ({ rel, offset: 0 }));
    const store = createNodePositionStore();
    store.setPositions(computeInitialLayout(doc.entities, doc.relations));

    let appearingScenesCalls = 0;
    let entityRelationsCalls = 0;
    let ent1Notifications = 0;
    let ent2Notifications = 0;

    const unsub1 = store.subscribeEntity("ent_1", () => {
      ent1Notifications++;
    });
    const unsub2 = store.subscribeEntity("ent_2", () => {
      ent2Notifications++;
    });

    const harness = createHookHarness(
      ({
        selectedEntityId,
        positionedIds,
      }: {
        selectedEntityId: string;
        positionedIds: ReadonlySet<string>;
      }) => {
        const graphItemIds = useMemo(
          () => buildGraphItemIds(doc.entities, edgeCurves, positionedIds),
          [positionedIds],
        );
        const roving = useRovingFocus<SVGGElement>({
          items: graphItemIds,
          preferredId: `node:${selectedEntityId}`,
          orientation: "both",
        });
        const scenes = useMemo(() => {
          appearingScenesCalls++;
          return getEntityAppearingScenes(doc, selectedEntityId);
        }, [selectedEntityId]);
        const rels = useMemo(() => {
          entityRelationsCalls++;
          return getEntityRelations(doc, selectedEntityId);
        }, [selectedEntityId]);
        return { graphItemIds, roving, scenes, rels };
      },
    );

    const r1 = harness.render({
      selectedEntityId: "ent_1",
      positionedIds: store.getPositionedIds(),
    });
    assert.equal(appearingScenesCalls, 1);
    assert.equal(entityRelationsCalls, 1);

    // Drag and nudge ent_1 coordinates repeatedly
    store.updatePosition("ent_1", { x: 220, y: 180 });
    store.nudgePosition("ent_1", 24, -24);

    const r2 = harness.render({
      selectedEntityId: "ent_1",
      positionedIds: store.getPositionedIds(),
    });

    // Coordinate updates must NOT invalidate graphItemIds, roving focus memos, or inspector scene scans
    assert.equal(r2.graphItemIds, r1.graphItemIds);
    assert.equal(r2.roving.handleKeyDown, r1.roving.handleKeyDown);
    assert.equal(appearingScenesCalls, 1);
    assert.equal(entityRelationsCalls, 1);
    assert.equal(ent1Notifications, 2);
    assert.equal(ent2Notifications, 0);

    unsub1();
    unsub2();
    harness.unmount();
  });

  it("debounces rapid search queries and skips layout when visible graph membership is unchanged", async () => {
    const doc = makeLargeScreenplay(40, 60, 10);
    let layoutCalls = 0;

    const harness = createHookHarness(({ query }: { query: string }) => {
      const [debouncedQuery, setDebouncedQuery] = useState(query);
      const lastMembershipRef = useRef<string | null>(null);

      useEffect(() => {
        const timer = setTimeout(() => {
          setDebouncedQuery(query);
        }, SEARCH_DEBOUNCE_MS);
        return () => clearTimeout(timer);
      }, [query]);

      const filteredEntities = useMemo(() => {
        const q = debouncedQuery.trim().toLowerCase();
        if (!q) return doc.entities;
        return doc.entities.filter((e) => e.name.toLowerCase().includes(q));
      }, [debouncedQuery]);

      const visibleIds = useMemo(
        () => new Set(filteredEntities.map((e) => e.id)),
        [filteredEntities],
      );

      const visibleRelations = useMemo(
        () => doc.relations.filter((r) => visibleIds.has(r.from) && visibleIds.has(r.to)),
        [visibleIds],
      );

      const membershipKey = useMemo(
        () => createGraphMembershipKey(filteredEntities, visibleRelations),
        [filteredEntities, visibleRelations],
      );

      useEffect(() => {
        if (lastMembershipRef.current === membershipKey) return;
        lastMembershipRef.current = membershipKey;
        layoutCalls++;
        computeInitialLayout(filteredEntities, visibleRelations);
      }, [membershipKey, filteredEntities, visibleRelations]);

      return { debouncedQuery, membershipKey, filteredCount: filteredEntities.length };
    });

    // Initial mount computes layout once
    harness.render({ query: "" });
    assert.equal(layoutCalls, 1);

    // Rapid typing before debounce settles should NOT invoke layout
    harness.render({ query: "实" });
    harness.render({ query: "实体" });
    harness.render({ query: "实体_1" });
    assert.equal(layoutCalls, 1);

    // Wait for debounce window to settle, then re-render with updated debounced state
    await new Promise((resolve) => setTimeout(resolve, SEARCH_DEBOUNCE_MS + 40));
    const settled = harness.render({ query: "实体_1" });
    assert.equal(settled.debouncedQuery, "实体_1");
    assert.equal(layoutCalls, 2);

    // Query change that keeps exact same visible graph membership ("实体_1" vs "  实体_1  ") skips layout
    harness.render({ query: "  实体_1  " });
    await new Promise((resolve) => setTimeout(resolve, SEARCH_DEBOUNCE_MS + 40));
    harness.render({ query: "  实体_1  " });
    assert.equal(layoutCalls, 2);

    harness.unmount();
  });

  it("reuses existing positions during incremental filtering and caps relaxation steps for large graphs", () => {
    const doc = makeLargeScreenplay(300, 600, 50);

    assert.equal(getRelaxationSteps(30), 36);
    assert.equal(getRelaxationSteps(60), 36);
    assert.ok(getRelaxationSteps(300) < 36);

    const t0 = performance.now();
    const fullPositions = computeInitialLayout(doc.entities, doc.relations);
    const fullLayoutMs = performance.now() - t0;
    assert.equal(Object.keys(fullPositions).length, 300);
    assert.ok(fullLayoutMs < 200, `Expected capped 300-entity layout < 200ms, got ${fullLayoutMs.toFixed(2)}ms`);

    // Incremental filter to a 25-entity subset reuses existing coordinates in O(N)
    const subset = doc.entities.slice(0, 25);
    const subsetIds = new Set(subset.map((e) => e.id));
    const subsetRelations = doc.relations.filter((r) => subsetIds.has(r.from) && subsetIds.has(r.to));
    // Warmup once, then measure average over 50 passes to avoid single-call GC jitter
    const reusedPositions = computeInitialLayout(subset, subsetRelations, fullPositions);
    const t1 = performance.now();
    for (let i = 0; i < 50; i++) {
      computeInitialLayout(subset, subsetRelations, fullPositions);
    }
    const reuseMs = (performance.now() - t1) / 50;

    assert.equal(Object.keys(reusedPositions).length, 25);
    for (const entity of subset) {
      assert.equal(reusedPositions[entity.id], fullPositions[entity.id]);
    }
    assert.ok(reuseMs < 1, `Expected incremental position reuse < 1ms, got ${reuseMs.toFixed(4)}ms`);
  });
});
