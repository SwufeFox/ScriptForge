import test from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { getSurvivingFocusCandidates } from "../src/lib/use-focus-restoration";
import { useRovingFocus, type UseRovingFocusOptions } from "../src/lib/use-roving-focus";

interface HookSlot {
  value: unknown;
  deps?: readonly unknown[];
  cleanup?: () => void;
}

function depsChanged(prev?: readonly unknown[], next?: readonly unknown[]): boolean {
  if (!prev || !next) return true;
  if (prev.length !== next.length) return true;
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

function makeMockElement() {
  let focusCount = 0;
  const el = {
    hasAttribute: () => false,
    getAttribute: () => null,
    focus: () => {
      focusCount++;
    },
  } as unknown as HTMLElement;
  return { el, getFocusCount: () => focusCount };
}

test("getSurvivingFocusCandidates", async (t) => {
  await t.test("prefers next surviving item, then nearest previous items", () => {
    const items = ["node:a", "node:b", "node:c", "node:d"];
    assert.deepEqual(getSurvivingFocusCandidates(items, ["node:b"]), [
      "node:c",
      "node:d",
      "node:a",
    ]);
  });

  await t.test("moves to previous surviving item when deleting the last item", () => {
    const items = ["scene:1", "scene:2", "scene:3"];
    assert.deepEqual(getSurvivingFocusCandidates(items, ["scene:3"]), [
      "scene:2",
      "scene:1",
    ]);
  });

  await t.test("moves to second item when deleting the first item", () => {
    const items = ["scene:1", "scene:2", "scene:3"];
    assert.deepEqual(getSurvivingFocusCandidates(items, ["scene:1"]), [
      "scene:2",
      "scene:3",
    ]);
  });

  await t.test("returns empty array when deleting the only item", () => {
    assert.deepEqual(getSurvivingFocusCandidates(["node:only"], ["node:only"]), []);
  });

  await t.test("excludes cascading deleted relations alongside a deleted entity", () => {
    const items = ["node:a", "node:b", "node:c", "edge:ab", "edge:bc", "edge:ac"];
    const removed = ["node:b", "edge:ab", "edge:bc"];
    assert.deepEqual(getSurvivingFocusCandidates(items, removed), [
      "node:c",
      "edge:ac",
      "node:a",
    ]);
  });

  await t.test("falls back to filtering remaining items when anchor is absent", () => {
    const items = ["node:a", "node:b"];
    assert.deepEqual(getSurvivingFocusCandidates(items, ["node:missing"]), [
      "node:a",
      "node:b",
    ]);
  });
});

test("useRovingFocus disabled-aware tabIndex and navigation", async (t) => {
  const BEAT_ACTIONS = ["direct-edit", "edit", "move-up", "move-down", "remove"] as const;

  await t.test("reassigns activeId and tabIndex=0 to preferredId when activeId becomes disabled", () => {
    const harness = createHookHarness((options: UseRovingFocusOptions) =>
      useRovingFocus<HTMLElement>(options),
    );

    // Beat 0 of a 2-beat scene: move-up is disabled, move-down is enabled
    const r1 = harness.render({
      items: BEAT_ACTIONS,
      preferredId: "edit",
      orientation: "horizontal",
      disabledIds: ["move-up"],
    });
    assert.equal(r1.activeId, "edit");
    assert.equal(r1.getTabIndex("edit"), 0);

    // User focuses move-down on Beat 0
    r1.setActiveId("move-down");
    const r2 = harness.render({
      items: BEAT_ACTIONS,
      preferredId: "edit",
      orientation: "horizontal",
      disabledIds: ["move-up"],
    });
    assert.equal(r2.activeId, "move-down");
    assert.equal(r2.getTabIndex("move-down"), 0);
    assert.equal(r2.getTabIndex("edit"), -1);

    // Beat 1 is deleted: move-down becomes disabled too
    const r3 = harness.render({
      items: BEAT_ACTIONS,
      preferredId: "edit",
      orientation: "horizontal",
      disabledIds: ["move-up", "move-down"],
    });
    assert.equal(r3.activeId, "edit");
    assert.equal(r3.getTabIndex("edit"), 0);
    assert.equal(r3.getTabIndex("move-down"), -1);
    assert.equal(r3.getTabIndex("move-up"), -1);

    harness.unmount();
  });

  await t.test("falls back to first enabled item when both activeId and preferredId are disabled", () => {
    const harness = createHookHarness((options: UseRovingFocusOptions) =>
      useRovingFocus<HTMLElement>(options),
    );

    const r1 = harness.render({
      items: BEAT_ACTIONS,
      preferredId: "edit",
      disabledIds: new Set(["direct-edit", "edit"]),
    });
    assert.equal(r1.activeId, "move-up");
    assert.equal(r1.getTabIndex("move-up"), 0);
    assert.equal(r1.getTabIndex("edit"), -1);
    assert.equal(r1.getTabIndex("direct-edit"), -1);

    harness.unmount();
  });

  await t.test("returns tabIndex=-1 for all items when every item is disabled and recovers when re-enabled", () => {
    const harness = createHookHarness((options: UseRovingFocusOptions) =>
      useRovingFocus<HTMLElement>(options),
    );

    // All items disabled (e.g. while agent is running)
    const rAllDisabled = harness.render({
      items: BEAT_ACTIONS,
      preferredId: "edit",
      disabledIds: BEAT_ACTIONS,
    });
    assert.equal(rAllDisabled.activeId, null);
    for (const id of BEAT_ACTIONS) {
      assert.equal(rAllDisabled.getTabIndex(id), -1);
    }

    // Re-enable remove only -> recovers to remove
    const rOneEnabled = harness.render({
      items: BEAT_ACTIONS,
      preferredId: "edit",
      disabledIds: ["direct-edit", "edit", "move-up", "move-down"],
    });
    assert.equal(rOneEnabled.activeId, "remove");
    assert.equal(rOneEnabled.getTabIndex("remove"), 0);

    // Re-enable preferredId ("edit") -> recovers cleanly to edit
    const rRecovered = harness.render({
      items: BEAT_ACTIONS,
      preferredId: "edit",
      disabledIds: ["move-up", "move-down"],
    });
    assert.equal(rRecovered.activeId, "edit");
    assert.equal(rRecovered.getTabIndex("edit"), 0);

    harness.unmount();
  });

  await t.test("supports isDisabled callback and skips disabled items during keyboard navigation and focusItem", () => {
    const harness = createHookHarness((options: UseRovingFocusOptions) =>
      useRovingFocus<HTMLElement>(options),
    );

    const disabled = new Set(["move-up", "move-down"]);
    const r1 = harness.render({
      items: BEAT_ACTIONS,
      preferredId: "edit",
      orientation: "horizontal",
      isDisabled: (id) => disabled.has(id),
    });

    const mocks = Object.fromEntries(BEAT_ACTIONS.map((id) => [id, makeMockElement()]));
    for (const id of BEAT_ACTIONS) {
      r1.registerItem(id)(mocks[id].el);
    }

    // focusItem ignores disabled items
    assert.equal(r1.focusItem("move-down"), false);
    assert.equal(mocks["move-down"].getFocusCount(), 0);

    // ArrowRight from "edit" skips disabled "move-up" and "move-down" to reach "remove"
    let prevented = false;
    let stopped = false;
    const handled = r1.handleKeyDown("edit", {
      key: "ArrowRight",
      shiftKey: false,
      ctrlKey: false,
      metaKey: false,
      altKey: false,
      preventDefault: () => {
        prevented = true;
      },
      stopPropagation: () => {
        stopped = true;
      },
    } as unknown as React.KeyboardEvent);

    assert.equal(handled, true);
    assert.equal(prevented, true);
    assert.equal(stopped, true);
    assert.equal(mocks["remove"].getFocusCount(), 1);

    harness.unmount();
  });
});
