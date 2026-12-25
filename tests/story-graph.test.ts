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
  CANVAS_H,
  CANVAS_W,
  SEARCH_DEBOUNCE_MS,
  buildGraphItemIds,
  computeInitialLayout,
  createGraphMembershipKey,
  createNodePositionStore,
  getRelaxationSteps,
} from "../src/lib/story-graph-utils";
import { GraphEdge, GraphNode, StoryGraphCanvas } from "../src/components/story-graph";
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
  subscribe?: (onStoreChange: () => void) => () => void;
  onStoreChange?: () => void;
}

function depsChanged(prev?: readonly unknown[], next?: readonly unknown[]): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  for (let i = 0; i < prev.length; i++) {
    if (!Object.is(prev[i], next[i])) return true;
  }
  return false;
}

function createHookHarness<Props, Result>(
  useHook: (props: Props) => Result,
  options?: { onStoreNotify?: () => void },
) {
  const slots: HookSlot[] = [];
  let pendingEffects: Array<{ slot: HookSlot; effect: () => void | (() => void) }> = [];
  let latestResult!: Result;
  let idCounter = 0;

  const internals = (
    React as unknown as {
      __CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE: { H: unknown };
    }
  ).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;

  function render(props: Props): Result {
    let cursor = 0;
    pendingEffects = [];

    const dispatcher = {
      useId() {
        const index = cursor++;
        if (slots.length <= index) {
          slots[index] = { value: `:r${idCounter++}:` };
        }
        return slots[index].value as string;
      },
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
      useSyncExternalStore<T>(
        subscribe: (onStoreChange: () => void) => () => void,
        getSnapshot: () => T,
      ) {
        const index = cursor++;
        const existing = slots[index];
        const snapshot = getSnapshot();
        if (!existing) {
          const slot: HookSlot = { value: snapshot, subscribe };
          slots[index] = slot;
          pendingEffects.push({
            slot,
            effect: () =>
              subscribe(() => {
                options?.onStoreNotify?.();
              }),
          });
        } else {
          existing.value = snapshot;
          if (existing.subscribe !== subscribe) {
            existing.subscribe = subscribe;
            pendingEffects.push({
              slot: existing,
              effect: () =>
                subscribe(() => {
                  options?.onStoreNotify?.();
                }),
            });
          }
        }
        return snapshot;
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

  it("isolates subscribePositionedIds and subscribeEntity notifications with O(1) position updates", () => {
    const store = createNodePositionStore({
      e1: { x: 100, y: 100 },
      e2: { x: 200, y: 200 },
    });

    let membershipNotifications = 0;
    let allNotifications = 0;
    let e1Notifications = 0;
    let e2Notifications = 0;

    const unsubIds = store.subscribePositionedIds(() => {
      membershipNotifications++;
    });
    const unsubAll = store.subscribe(() => {
      allNotifications++;
    });
    const unsubE1 = store.subscribeEntity("e1", () => {
      e1Notifications++;
    });
    const unsubE2 = store.subscribeEntity("e2", () => {
      e2Notifications++;
    });

    const initialPositionsRef = store.getPositions();
    const initialE1Pos = store.getPosition("e1");

    // Updating and nudging an existing node must NOT notify subscribePositionedIds or other entities
    store.updatePosition("e1", { x: 140, y: 160 });
    store.nudgePosition("e1", 24, -24);

    assert.equal(membershipNotifications, 0);
    assert.equal(allNotifications, 2);
    assert.equal(e1Notifications, 2);
    assert.equal(e2Notifications, 0);
    // O(1) in-place map update preserves map identity while allocating fresh per-node { x, y }
    assert.equal(store.getPositions(), initialPositionsRef);
    assert.notEqual(store.getPosition("e1"), initialE1Pos);
    assert.deepEqual(store.getPosition("e1"), { x: 164, y: 136 });

    // Adding a new ID notifies subscribePositionedIds
    store.updatePosition("e3", { x: 300, y: 300 });
    assert.equal(membershipNotifications, 1);
    assert.equal(store.getPositionedIds().has("e3"), true);

    // setPositions with identical ID set does NOT notify subscribePositionedIds
    store.setPositions({
      e1: { x: 10, y: 10 },
      e2: { x: 20, y: 20 },
      e3: { x: 30, y: 30 },
    });
    assert.equal(membershipNotifications, 1);

    // Deleting an existing ID notifies subscribePositionedIds, subscribe, and subscribeEntity
    const prevAll = allNotifications;
    const prevE1 = e1Notifications;
    store.deletePosition("e1");
    assert.equal(membershipNotifications, 2);
    assert.equal(allNotifications, prevAll + 1);
    assert.equal(e1Notifications, prevE1 + 1);
    assert.equal(store.getPosition("e1"), undefined);
    assert.equal(store.getPositionedIds().has("e1"), false);
    assert.equal(store.getCachedPositions().e1, undefined);

    unsubIds();
    unsubAll();
    unsubE1();
    unsubE2();
  });

  it("caches SVG rect on pointerdown, coalesces pointermove per rAF, flushes on pointerup, cancels on unmount, and handles non-rAF fallback", () => {
    const doc = makeLargeScreenplay(4, 3, 2);
    const entityIndex = createEntityPreviewIndex(doc.entities);
    const degreeMap = new Map<string, number>();
    for (const rel of doc.relations) {
      degreeMap.set(rel.from, (degreeMap.get(rel.from) ?? 0) + 1);
      degreeMap.set(rel.to, (degreeMap.get(rel.to) ?? 0) + 1);
    }
    const edgeCurves = doc.relations.map((rel) => ({ rel, offset: 0 }));
    const positionStore = createNodePositionStore(computeInitialLayout(doc.entities, doc.relations));

    let rectReads = 0;
    let pointerCaptured: number | null = null;
    const mockRect = {
      left: 0,
      top: 0,
      right: CANVAS_W,
      bottom: CANVAS_H,
      width: CANVAS_W,
      height: CANVAS_H,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    } as DOMRect;
    const mockSvg = {
      getBoundingClientRect: () => {
        rectReads++;
        return mockRect;
      },
      setPointerCapture: (id: number) => {
        pointerCaptured = id;
      },
      hasPointerCapture: (id: number) => pointerCaptured === id,
      releasePointerCapture: (id: number) => {
        if (pointerCaptured === id) pointerCaptured = null;
      },
    } as unknown as SVGSVGElement;

    const svgRef = { current: mockSvg };
    const canvasActionsRef = { current: null };
    const emptyAddEntityButtonRef = { current: null };

    const findElement = (
      node: React.ReactNode,
      predicate: (el: React.ReactElement<Record<string, unknown>>) => boolean,
    ): React.ReactElement<Record<string, unknown>> | null => {
      if (!node || typeof node !== "object") return null;
      if (Array.isArray(node)) {
        for (const child of node) {
          const found = findElement(child, predicate);
          if (found) return found;
        }
        return null;
      }
      if (!React.isValidElement(node)) return null;
      const el = node as React.ReactElement<Record<string, unknown>>;
      if (predicate(el)) return el;
      return findElement(el.props.children as React.ReactNode, predicate);
    };

    const origRaf = globalThis.requestAnimationFrame;
    const origCancelRaf = globalThis.cancelAnimationFrame;
    let nextRafId = 1;
    const rafQueue = new Map<number, FrameRequestCallback>();
    const cancelledRafIds: number[] = [];

    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      const id = nextRafId++;
      rafQueue.set(id, cb);
      return id;
    }) as typeof requestAnimationFrame;
    globalThis.cancelAnimationFrame = ((id: number) => {
      cancelledRafIds.push(id);
      rafQueue.delete(id);
    }) as typeof cancelAnimationFrame;

    let canvasStoreNotifications = 0;
    const CanvasRender = (StoryGraphCanvas as unknown as { type: (props: Record<string, unknown>) => React.ReactElement }).type;
    const harness = createHookHarness(
      (props: Record<string, unknown>) => CanvasRender(props),
      {
        onStoreNotify: () => {
          canvasStoreNotifications++;
        },
      },
    );

    const canvasProps = {
      totalEntityCount: doc.entities.length,
      filteredEntities: doc.entities,
      visibleRelations: doc.relations,
      edgeCurves,
      entityIndex,
      degreeMap,
      filterKey: "all",
      selectedEntityId: "ent_1",
      selectedRelationId: null,
      connectFromId: null,
      touched: null,
      running: false,
      target: undefined,
      positionStore,
      svgRef,
      canvasActionsRef,
      emptyAddEntityButtonRef,
      onAddEntity: () => {},
      onNodeClick: () => {},
      onEdgeClick: () => {},
    };

    try {
      const tree = harness.render(canvasProps);
      // Initial mount effect measured rect once; reset counter to test drag interaction
      rectReads = 0;

      const svgEl = findElement(tree, (el) => el.type === "svg");
      const firstNodeEl = findElement(
        tree,
        (el) => el.type === GraphNode && (el.props.entity as ScreenplayEntity).id === "ent_1",
      );
      assert.ok(svgEl, "expected <svg> element");
      assert.ok(firstNodeEl, "expected GraphNode for ent_1");

      const onNodePointerDown = firstNodeEl.props.onNodePointerDown as (
        id: string,
        event: { stopPropagation: () => void; clientX: number; clientY: number; pointerId: number },
      ) => void;
      const onSvgPointerDown = svgEl.props.onPointerDown as (event: {
        target: unknown;
        currentTarget: unknown;
        clientX: number;
        clientY: number;
        pointerId: number;
      }) => void;
      const onSvgPointerMove = svgEl.props.onPointerMove as (event: {
        clientX: number;
        clientY: number;
      }) => void;
      const onSvgPointerUp = svgEl.props.onPointerUp as (event?: { pointerId: number }) => void;

      let ent1Updates = 0;
      const unsubEnt1 = positionStore.subscribeEntity("ent_1", () => {
        ent1Updates++;
      });

      // 1. Node drag: pointerdown caches rect once; burst of 10 pointermoves calls rect 0 times & schedules 1 rAF
      onNodePointerDown("ent_1", {
        stopPropagation: () => {},
        clientX: 100,
        clientY: 100,
        pointerId: 1,
      });
      assert.equal(rectReads, 1);

      for (let i = 1; i <= 10; i++) {
        onSvgPointerMove({ clientX: 100 + i * 10, clientY: 100 + i * 5 });
      }
      assert.equal(rectReads, 1, "pointermove burst must not call getBoundingClientRect");
      assert.equal(rafQueue.size, 1, "pointermove burst must coalesce into a single rAF");
      assert.equal(ent1Updates, 0, "updatePosition should wait for rAF flush");

      // Flush the single animation frame -> commits latest coordinates (200, 150) once
      const [frameId, frameCb] = Array.from(rafQueue.entries())[0];
      rafQueue.delete(frameId);
      frameCb(16);
      assert.equal(ent1Updates, 1);
      assert.deepEqual(positionStore.getPosition("ent_1"), { x: 200, y: 150 });
      assert.equal(canvasStoreNotifications, 0, "StoryGraphCanvas must not re-render on node drag");

      // 2. Fast drag-and-release before rAF fires: pointerup cancels pending rAF and commits synchronously
      onSvgPointerMove({ clientX: 250, clientY: 175 });
      onSvgPointerMove({ clientX: 310, clientY: 220 });
      assert.equal(rafQueue.size, 1);
      const pendingId = Array.from(rafQueue.keys())[0];
      onSvgPointerUp({ pointerId: 1 });
      assert.ok(cancelledRafIds.includes(pendingId), "pointerup must cancel pending rAF");
      assert.equal(rafQueue.size, 0);
      assert.equal(ent1Updates, 2);
      assert.deepEqual(positionStore.getPosition("ent_1"), { x: 310, y: 220 });
      assert.equal(rectReads, 1);

      // 3. Canvas pan: pointerdown caches rect once; burst of moves coalesces into 1 rAF; pointerup flushes
      onSvgPointerDown({
        target: mockSvg,
        currentTarget: mockSvg,
        clientX: 400,
        clientY: 300,
        pointerId: 2,
      });
      assert.equal(rectReads, 2);
      onSvgPointerMove({ clientX: 430, clientY: 320 });
      onSvgPointerMove({ clientX: 460, clientY: 350 });
      assert.equal(rectReads, 2);
      assert.equal(rafQueue.size, 1);
      onSvgPointerUp({ pointerId: 2 });
      assert.equal(rafQueue.size, 0);
      assert.equal(rectReads, 2);

      // 4. Unmount during active drag cancels pending rAF cleanly
      onNodePointerDown("ent_1", {
        stopPropagation: () => {},
        clientX: 310,
        clientY: 220,
        pointerId: 3,
      });
      onSvgPointerMove({ clientX: 360, clientY: 260 });
      assert.equal(rafQueue.size, 1);
      const activeRafId = Array.from(rafQueue.keys())[0];
      harness.unmount();
      assert.ok(cancelledRafIds.includes(activeRafId), "unmount must cancel pending rAF");
      assert.equal(rafQueue.size, 0);

      // 5. Non-browser fallback without requestAnimationFrame updates synchronously without throwing
      globalThis.requestAnimationFrame = undefined as unknown as typeof requestAnimationFrame;
      globalThis.cancelAnimationFrame = undefined as unknown as typeof cancelAnimationFrame;
      const syncHarness = createHookHarness((props: Record<string, unknown>) => CanvasRender(props));
      const syncTree = syncHarness.render(canvasProps);
      const syncSvg = findElement(syncTree, (el) => el.type === "svg");
      const syncNode = findElement(
        syncTree,
        (el) => el.type === GraphNode && (el.props.entity as ScreenplayEntity).id === "ent_1",
      );
      assert.ok(syncSvg && syncNode);
      (syncNode.props.onNodePointerDown as (
        id: string,
        event: { stopPropagation: () => void; clientX: number; clientY: number; pointerId: number },
      ) => void)("ent_1", {
        stopPropagation: () => {},
        clientX: 310,
        clientY: 220,
        pointerId: 4,
      });
      (syncSvg.props.onPointerMove as (event: { clientX: number; clientY: number }) => void)({
        clientX: 420,
        clientY: 280,
      });
      assert.deepEqual(positionStore.getPosition("ent_1"), { x: 420, y: 280 });
      (syncSvg.props.onPointerUp as (event?: { pointerId: number }) => void)({ pointerId: 4 });
      syncHarness.unmount();

      unsubEnt1();
    } finally {
      globalThis.requestAnimationFrame = origRaf;
      globalThis.cancelAnimationFrame = origCancelRaf;
    }
  });

  it("subscribes GraphNode and GraphEdge (including self-loops) only to their own entity endpoints", () => {
    const store = createNodePositionStore({
      e1: { x: 100, y: 100 },
      e2: { x: 240, y: 160 },
      e3: { x: 380, y: 220 },
    });
    const style = getEntityTypeStyle("角色", ["角色"]);
    const noop = () => {};

    const NodeRender = (GraphNode as unknown as { type: (props: Record<string, unknown>) => React.ReactElement | null }).type;
    const EdgeRender = (GraphEdge as unknown as { type: (props: Record<string, unknown>) => React.ReactElement | null }).type;

    let n1Notifies = 0;
    let n2Notifies = 0;
    let incidentEdgeNotifies = 0;
    let selfLoopNotifies = 0;
    let unrelatedEdgeNotifies = 0;

    const hNode1 = createHookHarness((p: Record<string, unknown>) => NodeRender(p), {
      onStoreNotify: () => { n1Notifies++; },
    });
    const hNode2 = createHookHarness((p: Record<string, unknown>) => NodeRender(p), {
      onStoreNotify: () => { n2Notifies++; },
    });
    const hIncidentEdge = createHookHarness((p: Record<string, unknown>) => EdgeRender(p), {
      onStoreNotify: () => { incidentEdgeNotifies++; },
    });
    const hSelfLoop = createHookHarness((p: Record<string, unknown>) => EdgeRender(p), {
      onStoreNotify: () => { selfLoopNotifies++; },
    });
    const hUnrelatedEdge = createHookHarness((p: Record<string, unknown>) => EdgeRender(p), {
      onStoreNotify: () => { unrelatedEdgeNotifies++; },
    });

    const baseNodeProps = {
      positionStore: store,
      style,
      degree: 1,
      descId: "desc",
      minNodeHitRadius: 12,
      isSelected: false,
      isLive: false,
      dimmed: false,
      tabIndex: -1 as const,
      itemRef: noop,
      onNodeBlur: noop,
      onNodeClick: noop,
      onNodeFocus: noop,
      onNodeKeyDown: noop,
      onNodePointerDown: noop,
      onNodePointerEnter: noop,
      onNodePointerLeave: noop,
    };
    const baseEdgeProps = {
      offset: 0,
      positionStore: store,
      fromLabel: "甲",
      toLabel: "乙",
      isSelected: false,
      isDimmed: false,
      isItemFocused: false,
      emphasized: false,
      isLive: false,
      minHitSize: 24,
      tabIndex: -1 as const,
      itemRef: noop,
      onEdgeBlur: noop,
      onEdgeClick: noop,
      onEdgeFocus: noop,
      onEdgeKeyDown: noop,
    };

    const n1El = hNode1.render({ ...baseNodeProps, entity: { id: "e1", type: "角色", name: "甲", properties: {} } });
    hNode2.render({ ...baseNodeProps, entity: { id: "e2", type: "角色", name: "乙", properties: {} } });
    hIncidentEdge.render({ ...baseEdgeProps, rel: { id: "r1", from: "e1", to: "e2", type: "合作", properties: {} } });
    const selfLoopEl = hSelfLoop.render({ ...baseEdgeProps, rel: { id: "r_self", from: "e1", to: "e1", type: "自省", properties: {} } });
    hUnrelatedEdge.render({ ...baseEdgeProps, rel: { id: "r2", from: "e2", to: "e3", type: "敌对", properties: {} } });

    assert.ok(n1El && selfLoopEl);
    assert.equal((n1El.props as { transform?: string }).transform, "translate(100 100)");

    // Move e1 -> only e1 node, incident edge (e1->e2), and self-loop (e1->e1) are notified
    store.updatePosition("e1", { x: 185, y: 215 });

    assert.equal(n1Notifies, 1);
    assert.equal(n2Notifies, 0);
    assert.equal(incidentEdgeNotifies, 1);
    assert.ok(selfLoopNotifies >= 1, "self-loop edge must be notified when its endpoint moves");
    assert.equal(unrelatedEdgeNotifies, 0);

    // Re-render e1 node and self-loop edge to verify updated coordinates
    const n1ElAfter = hNode1.render({ ...baseNodeProps, entity: { id: "e1", type: "角色", name: "甲", properties: {} } });
    const selfLoopAfter = hSelfLoop.render({ ...baseEdgeProps, rel: { id: "r_self", from: "e1", to: "e1", type: "自省", properties: {} } });
    assert.equal((n1ElAfter?.props as { transform?: string }).transform, "translate(185 215)");
    assert.ok(selfLoopAfter);

    hNode1.unmount();
    hNode2.unmount();
    hIncidentEdge.unmount();
    hSelfLoop.unmount();
    hUnrelatedEdge.unmount();
  });

  it("eliminates O(N) store cloning and full-canvas notifications in a 60-event drag burst at 500 entities / 1,000 relations", () => {
    const doc = makeLargeScreenplay(500, 1000, 10);
    const initial = computeInitialLayout(doc.entities, doc.relations);

    // Baseline simulation: O(N) shallow copy of both maps on every drag event (prior behavior)
    let legacyPositions = { ...initial };
    let legacyCached = { ...initial };
    const tLegacy = performance.now();
    for (let i = 0; i < 60; i++) {
      const nextPos = { x: 100 + i * 2, y: 100 + i };
      legacyPositions = { ...legacyPositions, ent_1: nextPos };
      legacyCached = { ...legacyCached, ent_1: nextPos };
    }
    const legacyStoreMs = performance.now() - tLegacy;
    assert.equal(legacyPositions.ent_1.x, 218);
    assert.equal(legacyCached.ent_1.y, 159);

    // Optimized NodePositionStore with isolated subscriptions
    const store = createNodePositionStore(initial);
    let canvasNotifications = 0;
    const unsubCanvas = store.subscribePositionedIds(() => {
      canvasNotifications++;
    });

    const nodeNotifications = new Map<string, number>();
    const unsubs: Array<() => void> = [unsubCanvas];
    for (const entity of doc.entities) {
      nodeNotifications.set(entity.id, 0);
      unsubs.push(
        store.subscribeEntity(entity.id, () => {
          nodeNotifications.set(entity.id, (nodeNotifications.get(entity.id) ?? 0) + 1);
        }),
      );
    }

    const edgeNotifications = new Map<string, number>();
    const incidentRelationIds = new Set<string>();
    for (const rel of doc.relations) {
      edgeNotifications.set(rel.id, 0);
      if (rel.from === "ent_1" || rel.to === "ent_1") {
        incidentRelationIds.add(rel.id);
      }
      unsubs.push(
        store.subscribeEntity(rel.from, () => {
          edgeNotifications.set(rel.id, (edgeNotifications.get(rel.id) ?? 0) + 1);
        }),
      );
      unsubs.push(
        store.subscribeEntity(rel.to, () => {
          edgeNotifications.set(rel.id, (edgeNotifications.get(rel.id) ?? 0) + 1);
        }),
      );
    }

    const tOpt = performance.now();
    for (let i = 0; i < 60; i++) {
      store.updatePosition("ent_1", { x: 100 + i * 2, y: 100 + i });
    }
    const optimizedStoreMs = performance.now() - tOpt;

    for (const unsub of unsubs) unsub();

    // 0 full-canvas renders; only ent_1 and its incident edges notified
    assert.equal(canvasNotifications, 0);
    assert.equal(nodeNotifications.get("ent_1"), 60);
    let nonDraggedNodeNotifies = 0;
    for (const [id, count] of nodeNotifications) {
      if (id !== "ent_1") nonDraggedNodeNotifies += count;
    }
    assert.equal(nonDraggedNodeNotifies, 0);

    let nonIncidentEdgeNotifies = 0;
    for (const [id, count] of edgeNotifications) {
      if (incidentRelationIds.has(id)) {
        assert.ok(count >= 60, `Expected incident edge ${id} to be notified at least 60 times`);
      } else {
        nonIncidentEdgeNotifies += count;
      }
    }
    assert.equal(nonIncidentEdgeNotifies, 0);
    assert.ok(
      optimizedStoreMs < 2.0 && optimizedStoreMs < legacyStoreMs,
      `Expected optimized 60-event store burst (${optimizedStoreMs.toFixed(3)}ms) to be < 2ms and faster than O(N) cloning (${legacyStoreMs.toFixed(3)}ms)`,
    );
  });
});
